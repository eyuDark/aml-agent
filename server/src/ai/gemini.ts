// Gemini-backed investigator: plain fetch, no SDK. Never clears an alert — it only ever returns
// an advisory recommendation that validate.ts checks before anything downstream trusts it.
// NOTE: Google's docs also list a newer `/v1beta/interactions` API; we target the documented
// `generateContent` endpoint here pending confirmation that `interactions` should replace it.
import type { AiAnalysis, CaseFile, Investigator } from './types.js';

export const DEFAULT_MODEL = 'gemini-3.8-flash'; // current Flash model per Google's model list

const TIMEOUT_MS = 30_000;
const MAX_ERROR_BODY = 200;
const DEFAULT_MIN_SPACING_MS = 6_000; // ~10 req/min, the Gemini free tier

const endpoint = (model: string) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const SYSTEM_PROMPT = [
  'You are a Level 1 AML transaction-monitoring analyst assistant.',
  "Use ONLY the information in the case file you are given; never assume or invent facts outside it.",
  "Cite evidence only using IDs that appear in the case file's evidenceIds list.",
  'You cannot clear an alert: your recommendation is advisory only and is decided on by a human or a deterministic policy.',
  'When uncertain, prefer "escalate" or "needs_info" over "clear".',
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
  readonly promptVersion = 1;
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
      return await this.callOnce(body);
    } finally {
      sleep(this.minSpacingMs).then(releaseNext);
    }
  }

  private async callOnce(body: unknown): Promise<string> {
    const res = await this.fetchFn(endpoint(this.model), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      throw new Error(`Gemini HTTP ${res.status}: ${bodyText.slice(0, MAX_ERROR_BODY)}`);
    }
    const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!text) throw new Error('Gemini response missing candidates[0].content.parts[0].text');
    return text;
  }
}
