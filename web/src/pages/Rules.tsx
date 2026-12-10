import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import type { RuleView, RulePerformance, BacktestResult } from '../../../server/src/api/contract.js';
import { formatDateTime, formatRelative, ruleInfo } from '../format.js';

const MIN_NOTE_LENGTH = 5;

/** "lookbackHours" -> "Lookback hours". */
function humanizeKey(key: string): string {
  const words = key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function pct(n: number, total: number): string {
  return total > 0 ? `${Math.round((n / total) * 100)}%` : '—';
}

function verdict(r: BacktestResult): { text: string; tone: 'good' | 'bad' } {
  if (r.newlyMissed.length > 0) {
    const n = r.newlyMissed.length;
    return { text: `Misses ${n} planted case${n === 1 ? '' : 's'}`, tone: 'bad' };
  }
  const n = r.falsePositivesAvoided;
  return { text: `Removes ${n} false positive${n === 1 ? '' : 's'}, misses nothing`, tone: 'good' };
}

/** Two-step inline confirmation for a final, hard-to-undo action — no window.confirm. */
function ConfirmButton({
  label,
  confirmLabel,
  onConfirm,
  disabled,
}: {
  label: string;
  confirmLabel: string;
  onConfirm: () => void;
  disabled?: boolean;
}) {
  const [armed, setArmed] = useState(false);
  if (armed) {
    return (
      <span className="confirm-group">
        <button
          type="button"
          className="btn-danger"
          disabled={disabled}
          onClick={() => {
            setArmed(false);
            onConfirm();
          }}
        >
          {confirmLabel}
        </button>
        <button type="button" className="btn-secondary" disabled={disabled} onClick={() => setArmed(false)}>
          Cancel
        </button>
      </span>
    );
  }
  return (
    <button type="button" disabled={disabled} onClick={() => setArmed(true)}>
      {label}
    </button>
  );
}

function BacktestOutcome({ result }: { result: BacktestResult }) {
  const v = verdict(result);
  return (
    <div>
      <p className={v.tone === 'good' ? 'verdict-good' : 'verdict-bad'}>
        <span aria-hidden="true">{v.tone === 'good' ? '✓ ' : '⚠ '}</span>
        {v.text}
      </p>
      <p className="muted">
        Window {formatDateTime(result.windowFrom)} – {formatDateTime(result.windowTo)} · live {result.liveAlerts}{' '}
        alerts vs proposed {result.proposedAlerts} alerts · {result.falsePositivesAvoided} false positive
        {result.falsePositivesAvoided === 1 ? '' : 's'} avoided
      </p>
      <div className="case-columns">
        <div>
          <h4>Added ({result.added.length})</h4>
          {result.added.length === 0 ? (
            <p className="muted">None.</p>
          ) : (
            <ul>
              {result.added.map((a) => (
                <li key={a.key}>Customer {a.customerId}</li>
              ))}
            </ul>
          )}
        </div>
        <div>
          <h4>Removed ({result.removed.length})</h4>
          {result.removed.length === 0 ? (
            <p className="muted">None.</p>
          ) : (
            <ul>
              {result.removed.map((r) => (
                <li key={r.key}>
                  Customer {r.customerId}
                  {r.benign && ' — false positive avoided'}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      {result.newlyMissed.length > 0 && (
        <ul className="newly-missed-list">
          {result.newlyMissed.map((m, i) => (
            <li key={i}>
              <span aria-hidden="true">⚠ </span>
              Planted scenario {m.scenario} for customer {m.customerId} would be missed
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RuleCard({ rule, onChanged }: { rule: RuleView; onChanged: () => void }) {
  const [draft, setDraft] = useState<Record<string, number>>(rule.active.config);
  const [result, setResult] = useState<BacktestResult | null>(null);
  const [running, setRunning] = useState(false);
  const [note, setNote] = useState('');
  const [approving, setApproving] = useState(false);
  const [cardError, setCardError] = useState<string | null>(null);
  const [approvedMsg, setApprovedMsg] = useState<string | null>(null);
  const [pendingApproval, setPendingApproval] = useState(false);
  const [past, setPast] = useState<BacktestResult[] | null>(null);
  const prevActiveId = useRef(rule.active.id);

  useEffect(() => {
    if (pendingApproval && rule.active.id !== prevActiveId.current) {
      setApprovedMsg(`${rule.ruleId}@${rule.active.version} is now active`);
      setPendingApproval(false);
      setResult(null);
      setNote('');
      setDraft(rule.active.config);
    }
    prevActiveId.current = rule.active.id;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rule.active.id]);

  function runBacktest() {
    setRunning(true);
    setCardError(null);
    setApprovedMsg(null);
    api
      .runBacktest(rule.ruleId, { config: draft })
      .then((res) => setResult(res))
      .catch((e: Error) => setCardError(e.message))
      .finally(() => setRunning(false));
  }

  function approve() {
    if (!result) return;
    if (note.trim().length < MIN_NOTE_LENGTH) {
      setCardError(`Note must be at least ${MIN_NOTE_LENGTH} characters.`);
      return;
    }
    setApproving(true);
    setCardError(null);
    api
      .approveVersion(rule.ruleId, { backtestId: result.id, note })
      .then(() => {
        setPendingApproval(true);
        onChanged();
      })
      .catch((e: Error) => {
        const status = (e as { status?: number }).status;
        setCardError(
          status === 409 ? 'This backtest is out of date — the rule changed since. Run it again.' : e.message,
        );
      })
      .finally(() => setApproving(false));
  }

  function loadPast() {
    if (past !== null) return;
    api.getBacktests(rule.ruleId).then(setPast).catch((e: Error) => setCardError(e.message));
  }

  return (
    <section>
      <h3>{ruleInfo(rule.ruleId).label}</h3>
      {cardError && <p className="error-banner">{cardError}</p>}
      {approvedMsg && (
        <p className="status-message" role="status" aria-live="polite">
          {approvedMsg}
        </p>
      )}

      <h4>Active version (v{rule.active.version})</h4>
      <p className="muted">
        Approved by {rule.active.approvedBy} · {formatRelative(rule.active.approvedAt).text}
      </p>
      <dl className="evidence-grid">
        {Object.entries(rule.active.config).map(([k, v]) => (
          <div className="evidence-row" key={k}>
            <dt>{humanizeKey(k)}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>

      <h4>Version history</h4>
      <ul>
        {rule.history.map((h) => (
          <li key={h.id}>
            v{h.version} — {h.approvedBy} · {formatRelative(h.approvedAt).text}
            {h.active && (
              <>
                {' '}
                <span className="pill pill-clear">Active</span>
              </>
            )}
          </li>
        ))}
      </ul>

      <h4>Backtest a change</h4>
      <form
        className="config-form"
        onSubmit={(e) => {
          e.preventDefault();
          runBacktest();
        }}
      >
        {Object.entries(rule.active.config).map(([key, activeValue]) => (
          <label className="field-label" key={key}>
            {humanizeKey(key)}
            {draft[key] !== activeValue && <span className="muted"> (changed)</span>}
            <input
              type="number"
              value={draft[key]}
              onChange={(e) => setDraft((d) => ({ ...d, [key]: Number(e.target.value) }))}
            />
          </label>
        ))}
        <button type="submit" disabled={running}>
          {running ? 'Running…' : 'Run backtest'}
        </button>
      </form>

      {result && (
        <>
          <BacktestOutcome result={result} />
          <div className="field-label">
            <label htmlFor={`approve-note-${rule.ruleId}`}>Note (required, min {MIN_NOTE_LENGTH} characters)</label>
            <textarea id={`approve-note-${rule.ruleId}`} value={note} onChange={(e) => setNote(e.target.value)} rows={2} />
          </div>
          <div className="button-row">
            <ConfirmButton
              label="Approve as new version"
              confirmLabel="Confirm"
              disabled={approving || note.trim().length < MIN_NOTE_LENGTH}
              onConfirm={approve}
            />
          </div>
        </>
      )}

      <details onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && loadPast()}>
        <summary>Past backtests</summary>
        {past === null ? (
          <p className="muted">Loading…</p>
        ) : past.length === 0 ? (
          <div className="empty-state">No backtests run yet.</div>
        ) : (
          <ul>
            {past.map((b) => {
              const changed = Object.keys(b.proposedConfig).filter((k) => b.proposedConfig[k] !== rule.active.config[k]);
              const v = verdict(b);
              return (
                <li key={b.id}>
                  {formatRelative(b.createdAt).text} — changed: {changed.length ? changed.map(humanizeKey).join(', ') : 'none'} —{' '}
                  <span className={v.tone === 'good' ? 'verdict-good' : 'verdict-bad'}>{v.text}</span>
                </li>
              );
            })}
          </ul>
        )}
      </details>
    </section>
  );
}

export default function RulesPage() {
  const [rules, setRules] = useState<RuleView[] | null>(null);
  const [performance, setPerformance] = useState<RulePerformance[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    Promise.all([api.getRules(), api.getRulePerformance()])
      .then(([r, p]) => {
        setRules(r);
        setPerformance(p);
        setError(null);
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  if (!rules || !performance) {
    return (
      <div>
        <h2>Rules</h2>
        {error ? (
          <p className="error-banner">
            {error}
            <button type="button" onClick={load}>
              Retry
            </button>
          </p>
        ) : (
          <div className="stat-cards" aria-hidden="true">
            {Array.from({ length: 3 }).map((_, i) => (
              <div className="stat-card" key={i}>
                <span className="skeleton-block" style={{ width: '50%', display: 'block', marginBottom: 8 }} />
                <span className="skeleton-block" style={{ width: '80%', display: 'block' }} />
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  const versionInfo = new Map<string, { version: number; active: boolean }>();
  rules.forEach((r) => r.history.forEach((h) => versionInfo.set(h.id, { version: h.version, active: h.active })));

  return (
    <div>
      <h2>Rules</h2>
      {error && (
        <p className="error-banner">
          {error}
          <button type="button" onClick={load}>
            Retry
          </button>
        </p>
      )}

      <section>
        <h3>Performance by version</h3>
        {performance.length === 0 ? (
          <div className="empty-state">No rule versions yet.</div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Rule</th>
                <th>Version</th>
                <th className="num">Alerts</th>
                <th className="num">Open</th>
                <th className="num">Escalated</th>
                <th className="num">Auto-cleared</th>
                <th className="num">Officer-cleared</th>
                <th className="num">Labelled precision</th>
              </tr>
            </thead>
            <tbody>
              {performance.map((p) => {
                const v = versionInfo.get(p.ruleVersionId);
                return (
                  <tr key={p.ruleVersionId} className={v?.active ? 'row-active' : undefined}>
                    <td className="nowrap">{ruleInfo(p.ruleId).label}</td>
                    <td className="mono-cell">
                      v{v?.version ?? '?'}
                      {v?.active && (
                        <>
                          {' '}
                          <span className="pill pill-clear">Active</span>
                        </>
                      )}
                    </td>
                    <td className="num">{p.alerts}</td>
                    <td className="num">{p.open}</td>
                    <td className="num">{p.escalated}</td>
                    <td className="num">{p.autoCleared}</td>
                    <td className="num">
                      {p.officerCleared} ({pct(p.officerCleared, p.alerts)})
                    </td>
                    <td className="num">{p.labelledPrecision === null ? '—' : `${Math.round(p.labelledPrecision * 100)}%`}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      {rules.map((r) => (
        <RuleCard key={r.ruleId} rule={r} onChanged={load} />
      ))}
    </div>
  );
}
