// Gemini-backed investigator: plain fetch, no SDK. Never clears an alert — it only ever returns
// an advisory recommendation that validate.ts checks before anything downstream trusts it.
// NOTE: Google's docs also list a newer `/v1beta/interactions` API; we target the documented
// `generateContent` endpoint here pending confirmation that `interactions` should replace it.
import type { AiAnalysis, CaseFile, Investigator } from './types.js';
import { logger } from '../lib/log.js';

const aiLog = logger('ai');

export const DEFAULT_MODEL = 'gemini-3.5-flash-lite'; // Flash-Lite: the larger free-tier daily quota (Flash is ~20 req/day)
// Used when the primary model is overloaded (503) or rate-limited (429); verified with structured output.
export const FALLBACK_MODEL = 'gemini-3.8-flash'; // when Flash-Lite is overloaded (503) or rate-limited
const RETRY_DELAYS_MS = [2_000, 6_000];
// A bare 404 with an empty body is observed intermittently from Google on flaky links (the same
// model answers 200 seconds later), so it is retried; a 404 with an error body is a real "not found".
const isTransient = (e: unknown) =>
  e instanceof Error && /Gemini HTTP (429|500|502|503|504)|Gemini HTTP 404: $|aborted|timeout|fetch failed/i.test(e.message);

const TIMEOUT_MS = 30_000;
const MAX_ERROR_BODY = 200;
const DEFAULT_MIN_SPACING_MS = 5_000; // ≤12 req/min: under Flash-Lite's free 15 RPM

const endpoint = (model: string) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const SYSTEM_PROMPT = [
  'You are a Level 1 AML transaction-monitoring analyst assistant for a digital wallet.',
  "Use ONLY the information in the case file you are given; never assume or invent facts outside it.",
  "Cite evidence only using IDs that appear in the case file's evidenceIds list.",
  'You cannot clear an alert: your recommendation is advisory only and is decided on by a human or a deterministic policy.',
  'Recommendations: "escalate" = the evidence shows suspicious activity that would justify a suspicious activity report',
  '(e.g. structuring just under a threshold, rapid pass-through of funds, layering, sanctions exposure, funds forwarded through linked accounts);',
  '"needs_info" = the activity is unusual but has a plausible legitimate explanation that a human should confirm;',
  '"clear" = the activity is fully explained by the customer profile and history (e.g. salary from the stated employer on its usual day, followed by rent).',
  'A rule firing (such as a volume spike) is a reason to look, not evidence of suspicion by itself: weigh the explanation in the profile,',
  'memos, counterparties and 90-day history. Reserve "escalate" for concrete red flags; when torn between clear and needs_info, choose needs_info.',
].join(' ');

// Mirrors AiAnalysisSchema (src/ai/types.ts) as a JSON Schema for generationConfig.responseJsonSchema.
const RESPONSE_JSON_SCHEMA = {
  type: 'object',
  properties: {
    narrative: { type: 'string' },
    riskFactors: {
      type: 'array',
      items: {
        type: 'object',
        properties: { factor: { type: 'string' }, evidenceIds: { type: 'array', items: { type: 'string' } } },
        required: ['factor', 'evidenceIds'],
      },
    },
    mitigatingFactors: {
      type: 'array',
      items: {
        type: 'object',
        properties: { factor: { type: 'string' }, evidenceIds: { type: 'array', items: { type: 'string' } } },
        required: ['factor', 'evidenceIds'],
      },
    },
    recommendation: { type: 'string', enum: ['clear', 'escalate', 'needs_info'] },
    confidenceNote: { type: 'string' },
  },
  required: ['narrative', 'riskFactors', 'mitigatingFactors', 'recommendation', 'confidenceNote'],
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class GeminiInvestigator implements Investigator {
  readonly model: string;
  readonly promptVersion = 2;
  private readonly apiKey: string;
  private readonly minSpacingMs: number;
  private readonly fetchFn: typeof fetch;
  /** Serializes calls through this chain so concurrent callers still get the min spacing. */
  private chain: Promise<void> = Promise.resolve();

  constructor(
    apiKey: string,
    model: string = DEFAULT_MODEL,
    minSpacingMs: number = DEFAULT_MIN_SPACING_MS,
    fetchFn: typeof fetch = fetch,
    private readonly fallbackModel: string = FALLBACK_MODEL,
    private readonly retryDelaysMs: number[] = RETRY_DELAYS_MS,
  ) {
    this.apiKey = apiKey;
    this.model = model;
    this.minSpacingMs = minSpacingMs;
    this.fetchFn = fetchFn;
  }

  async investigate(caseFile: CaseFile): Promise<unknown> {
    const text = await this.throttled({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: JSON.stringify(caseFile) }] }],
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: RESPONSE_JSON_SCHEMA },
    });
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('Gemini response text was not valid JSON');
    }
  }

  async draftSar(caseFile: CaseFile, analysis: AiAnalysis): Promise<string> {
    const prompt = [
      'Draft a Suspicious Activity Report (SAR) in plain text from the case file and analysis below.',
      'Start the document with exactly this line: "DRAFT - requires officer approval".',
      'Then include these sections, each on its own line(s): Subject, Activity Summary, Timeline, Amounts, Red Flags, Recommended Action.',
      'Case file:',
      JSON.stringify(caseFile),
      'Analysis:',
      JSON.stringify(analysis),
    ].join('\n');
    const text = await this.throttled({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
    });
    return text.trim();
  }

  /** Runs one request, serialized after any in-flight call plus the minimum spacing. */
  private async throttled(body: unknown): Promise<string> {
    const previous = this.chain;
    let releaseNext!: () => void;
    this.chain = new Promise<void>((resolve) => {
      releaseNext = resolve;
    });
    await previous;
    try {
      return await this.callWithFallback(body);
    } finally {
      sleep(this.minSpacingMs).then(releaseNext);
    }
  }

  /** Models whose free-tier daily quota ran out in this process; skipped until restart. */
  private readonly exhaustedModels = new Set<string>();

  /** Model that answered the last call (the fallback when the primary was overloaded). */
  lastModelUsed: string | undefined;

  private async callWithFallback(body: unknown): Promise<string> {
    const models = (this.model === this.fallbackModel ? [this.model] : [this.model, this.fallbackModel]).filter(
      (m) => !this.exhaustedModels.has(m),
    );
    if (models.length === 0) throw new Error('Gemini daily quota exhausted on all configured models');
    let lastError: unknown;
    for (const model of models) {
      for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt++) {
        try {
          const text = await this.callOnce(body, model);
          this.lastModelUsed = model;
          if (model !== this.model) aiLog.warn('primary model unavailable; answered by fallback', { primary: this.model, fallback: model });
          return text;
        } catch (e) {
          lastError = e;
          if (e instanceof Error && e.message.startsWith('Gemini daily quota exhausted')) {
            aiLog.error('daily quota exhausted; skipping this model until restart', { model });
            break; // try the next model, if any
          }
          if (!isTransient(e)) throw e; // bad request/auth: retrying won't help
          const msg = e instanceof Error ? e.message.slice(0, 120) : String(e);
          aiLog.warn('gemini call failed (transient)', { model, attempt: attempt + 1, error: msg, next: attempt < this.retryDelaysMs.length ? `retry in ${this.retryDelaysMs[attempt]! / 1000}s` : 'try next model' });
          if (attempt < this.retryDelaysMs.length) await sleep(this.retryDelaysMs[attempt]!);
        }
      }
    }
    aiLog.error('gemini unavailable on all models; job will be retried by the queue (alert stays open)');
    throw lastError; // the queue retries the job later; the alert stays open meanwhile
  }

  private async callOnce(body: unknown, model: string): Promise<string> {
    const res = await this.fetchFn(endpoint(model), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      if (res.status === 429 && /PerDay/i.test(bodyText)) {
        // Free tier: ~20 requests/day/model. Retrying can't help until the quota resets, so stop
        // calling this model for the rest of the process (the alert stays open; the queue dead-letters).
        this.exhaustedModels.add(model);
        throw new Error(`Gemini daily quota exhausted for ${model}`);
      }
      throw new Error(`Gemini HTTP ${res.status}: ${bodyText.slice(0, MAX_ERROR_BODY)}`);
    }
    const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    const parts = (data.candidates?.[0]?.content?.parts ?? []) as { text?: string; thought?: boolean }[];
    const text = parts.filter((p) => !p.thought).map((p) => p.text ?? '').join('');
    if (!text) throw new Error('Gemini response missing candidates[0].content.parts[0].text');
    return text;
  }
}
