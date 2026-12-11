import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import type { AlertDetail, ClusterView, DecisionRequest, RiskView } from '../../../server/src/api/contract.js';
import { formatDateTime, formatMoney, formatRelative, formatSla, humanize, riskBand, ruleInfo } from '../format.js';
import ClusterGraph from '../components/ClusterGraph.js';

const MIN_NOTE_LENGTH = 5;

/** "bandFloorMinor" -> "Band floor"; "spanHours" -> "Span hours". */
function evidenceLabel(key: string): string {
  const words = key.replace(/Minor$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function EvidenceChips({ ids, onPick }: { ids: string[]; onPick: (id: string) => void }) {
  if (ids.length === 0) return null;
  return (
    <span className="chip-list">
      {ids.map((id) => (
        <button key={id} type="button" className="chip" onClick={() => onPick(id)} title="Jump to evidence">
          {id}
        </button>
      ))}
    </span>
  );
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

export default function CasePage({ id }: { id: string }) {
  const [data, setData] = useState<AlertDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [decisionNote, setDecisionNote] = useState('');
  const [decisionWarning, setDecisionWarning] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sarDraft, setSarDraft] = useState('');
  const [sarNote, setSarNote] = useState('');
  const [sarWarning, setSarWarning] = useState<string | null>(null);
  const [risk, setRisk] = useState<RiskView | null>(null);
  const [riskMissing, setRiskMissing] = useState(false);
  const [overrideScore, setOverrideScore] = useState('');
  const [overrideNote, setOverrideNote] = useState('');
  const [overrideWarning, setOverrideWarning] = useState<string | null>(null);
  const [cluster, setCluster] = useState<ClusterView | null>(null);
  const [clusterNote, setClusterNote] = useState('');
  const [clusterWarning, setClusterWarning] = useState<string | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  function load() {
    api
      .getAlert(id)
      .then((d) => {
        setData(d);
        setSarDraft(d.case?.sarDraft ?? '');
        setError(null);
        loadRisk(d.customer.id);
        if (d.alert.clusterId) loadCluster(d.alert.clusterId);
      })
      .catch((e: Error) => setError(e.message));
  }

  function loadRisk(customerId: string) {
    api
      .getRisk(customerId)
      .then((r) => {
        setRisk(r);
        setRiskMissing(false);
      })
      .catch((e: Error) => {
        if (e.message.includes('no risk score')) {
          setRisk(null);
          setRiskMissing(true);
        } else {
          setError(e.message);
        }
      });
  }

  function loadCluster(clusterId: string) {
    api.getCluster(clusterId).then(setCluster).catch((e: Error) => setError(e.message));
  }

  useEffect(() => {
    setData(null);
    setRisk(null);
    setRiskMissing(false);
    setCluster(null);
    setStatusMessage(null);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  function submitOverride() {
    if (!data) return;
    const score = Number(overrideScore);
    if (overrideScore.trim() === '' || !Number.isInteger(score) || score < 0 || score > 100) {
      setOverrideWarning('Score must be a whole number between 0 and 100.');
      return;
    }
    if (overrideNote.trim().length < MIN_NOTE_LENGTH) {
      setOverrideWarning(`Note must be at least ${MIN_NOTE_LENGTH} characters.`);
      return;
    }
    setOverrideWarning(null);
    setBusy(true);
    api
      .overrideRisk(data.customer.id, { score, note: overrideNote.trim() })
      .then(() => {
        setOverrideNote('');
        setOverrideScore('');
        setStatusMessage('Risk score override saved.');
        loadRisk(data.customer.id);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  function runClusterDecision(action: 'confirm' | 'dismiss') {
    const clusterId = data?.alert.clusterId;
    if (!clusterId) return;
    if (clusterNote.trim().length < MIN_NOTE_LENGTH) {
      setClusterWarning(`Note must be at least ${MIN_NOTE_LENGTH} characters.`);
      return;
    }
    setClusterWarning(null);
    setBusy(true);
    api
      .decideCluster(clusterId, { action, note: clusterNote.trim() })
      .then(() => {
        setClusterNote('');
        setStatusMessage(`Ring ${action === 'confirm' ? 'confirmed' : 'dismissed'}.`);
        loadCluster(clusterId);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  function jumpTo(evidenceId: string) {
    setHighlightedId(evidenceId);
    const el = document.getElementById(`ev-${evidenceId}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => setHighlightedId(null), 2500);
  }

  function runDecision(action: DecisionRequest['action']) {
    if (decisionNote.trim().length < MIN_NOTE_LENGTH) {
      setDecisionWarning(`Note must be at least ${MIN_NOTE_LENGTH} characters.`);
      return;
    }
    setDecisionWarning(null);
    setBusy(true);
    api
      .decide(id, { action, note: decisionNote.trim() })
      .then(() => {
        setDecisionNote('');
        setStatusMessage(`Alert ${action === 'clear' ? 'cleared' : action === 'escalate' ? 'escalated' : 'reopened'}.`);
        load();
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  function runInvestigate() {
    setBusy(true);
    api
      .investigate(id)
      .then(() => {
        setStatusMessage('Re-investigation queued — the new Gemini analysis appears in ~15 seconds.');
        // The worker runs in the background; refresh twice so the new analysis shows up on its own.
        setTimeout(load, 12_000);
        setTimeout(load, 25_000);
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  function saveSar() {
    if (!data?.case) return;
    setBusy(true);
    api
      .updateSar(data.case.id, { sarDraft })
      .then(() => {
        setStatusMessage('SAR draft saved.');
        load();
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  function decideSar(action: 'approve' | 'reject') {
    if (!data?.case) return;
    if (sarNote.trim().length < MIN_NOTE_LENGTH) {
      setSarWarning(`Note must be at least ${MIN_NOTE_LENGTH} characters.`);
      return;
    }
    setSarWarning(null);
    setBusy(true);
    api
      .updateSar(data.case.id, { action, note: sarNote.trim() })
      .then(() => {
        setSarNote('');
        setStatusMessage(`SAR ${action === 'approve' ? 'approved' : 'rejected'}.`);
        load();
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  if (error && !data) {
    return (
      <div>
        <p className="error-banner">
          {error}
          <button type="button" onClick={load}>
            Retry
          </button>
        </p>
      </div>
    );
  }
  if (!data) return <p>Loading…</p>;

  const { alert, customer, case: theCase, transactions, analysis, screening, timeline } = data;
  // Mirrors the API rule: undecided cases, or officer-review cases no one has acted on yet.
  const canRerun =
    !theCase ||
    theCase.disposition === 'pending' ||
    (theCase.disposition === 'human_review' && theCase.alerts.every((a) => a.status === 'open' || a.status === 'investigating'));
  const sla = formatSla(alert.slaDueAt);
  const otherAlerts = theCase?.alerts.filter((a) => a.id !== id) ?? [];

  return (
    <div className="case-view">
      <a href="#/queue" className="back-link">
        ← Back to queue
      </a>
      {error && (
        <p className="error-banner">
          {error}
          <button type="button" onClick={load}>
            Retry
          </button>
        </p>
      )}
      {statusMessage && (
        <p className="status-message" role="status" aria-live="polite">
          {statusMessage}
        </p>
      )}

      <section className="case-header">
        <h2>{alert.summary}</h2>
        <div className="case-header-meta">
          <span className={`badge badge-${alert.severity}`}>{alert.severity}</span>
          <span title={ruleInfo(alert.ruleId).description}>
            Rule: <strong>{ruleInfo(alert.ruleId).label}</strong> <span className="muted">({alert.ruleVersionId})</span>
          </span>
          <span>
            Status: <span className="badge badge-neutral">{humanize(alert.status)}</span>
          </span>
          <span>
            Case disposition:{' '}
            {theCase ? (
              theCase.disposition === 'human_review' ? (
                <span className="badge badge-needs-officer">Needs officer</span>
              ) : (
                <span className="badge badge-neutral">{humanize(theCase.disposition)}</span>
              )
            ) : (
              '—'
            )}
          </span>
          <span className={sla.overdue ? 'sla-overdue' : ''}>
            {sla.overdue && <span aria-hidden="true">⚠ </span>}
            SLA: {sla.text}
          </span>
        </div>
        {ruleInfo(alert.ruleId).description && <p className="muted rule-description">{ruleInfo(alert.ruleId).description}</p>}
        <p className="customer-line">
          <strong>{customer.name}</strong>
          <span className="muted">
            {' '}
            {customer.segment} · onboarding risk {customer.onboardingRisk}
            {customer.employerName ? ` · employer: ${customer.employerName}` : ''}
          </span>
          {' '}— Risk score:{' '}
          {risk && <span className={`risk-badge risk-${riskBand(risk.score)}`}>{risk.score}</span>}
          {riskMissing && <span className="muted">no score yet</span>}
          {!risk && !riskMissing && <span className="muted">loading…</span>}
        </p>
        {risk && risk.events.length > 0 && (
          <details className="risk-events-details">
            <summary>Recent risk events</summary>
            <ul>
              {risk.events.slice(0, 5).map((ev, i) => {
                const when = formatRelative(ev.createdAt);
                return (
                  <li key={i}>
                    {ev.component}: {ev.delta > 0 ? '+' : ''}
                    {ev.delta} (<span title={when.title}>{when.text}</span>)
                  </li>
                );
              })}
            </ul>
          </details>
        )}
        <details className="risk-override-form">
          <summary>Override score</summary>
          <label className="field-label">
            Score (0–100)
            <input
              type="number"
              min={0}
              max={100}
              value={overrideScore}
              onChange={(e) => setOverrideScore(e.target.value)}
            />
          </label>
          <label className="field-label">
            Note (required, min {MIN_NOTE_LENGTH} characters)
            <textarea value={overrideNote} onChange={(e) => setOverrideNote(e.target.value)} rows={2} />
          </label>
          {overrideWarning && <p className="error-banner">{overrideWarning}</p>}
          <div className="button-row">
            <button type="button" onClick={submitOverride} disabled={busy}>
              Save override
            </button>
          </div>
        </details>
        {otherAlerts.length > 0 && (
          <p>
            Other alerts on this case:{' '}
            {otherAlerts.map((a, i) => (
              <span key={a.id}>
                {i > 0 && ', '}
                <a href={`#/alerts/${a.id}`}>{a.summary}</a>
              </span>
            ))}
          </p>
        )}
      </section>

      <section className="decision-bar">
        <h3>Officer decision</h3>
        <p className="muted decision-hint">Only an officer can clear, escalate or reopen. Every decision is audited and needs a note.</p>
        <label className="field-label">
          Note (required, min {MIN_NOTE_LENGTH} characters)
          <textarea value={decisionNote} onChange={(e) => setDecisionNote(e.target.value)} rows={2} />
        </label>
        {decisionWarning && <p className="error-banner">{decisionWarning}</p>}
        <div className="button-row action-group" role="group" aria-label="Decision actions">
          <ConfirmButton label="Clear" confirmLabel="Confirm clear" disabled={busy} onConfirm={() => runDecision('clear')} />
          <button type="button" className="btn-danger" onClick={() => runDecision('escalate')} disabled={busy}>
            Escalate
          </button>
          <button type="button" className="btn-secondary" onClick={() => runDecision('reopen')} disabled={busy}>
            Reopen
          </button>
        </div>
      </section>

      <div className="case-columns">
        <div className="case-col-left">
          <section>
            <h3>Evidence</h3>
            <dl className="evidence-grid">
              {Object.entries(alert.evidence).map(([key, value]) => (
                <div key={key} id={`ev-${key}`} className={highlightedId === key ? 'evidence-row highlighted' : 'evidence-row'}>
                  <dt>{evidenceLabel(key)}</dt>
                  <dd>
                    {key.endsWith('Minor') && typeof value === 'number' && transactions[0]
                      ? formatMoney(value, transactions[0].currency)
                      : typeof value === 'string'
                        ? value
                        : JSON.stringify(value)}
                  </dd>
                </div>
              ))}
            </dl>
          </section>

          <section>
            <h3>Transactions</h3>
            {transactions.length === 0 && <p className="muted">No transactions linked to this alert.</p>}
            {transactions.length > 0 && (
            <table className="data-table">
              <thead>
                <tr>
                  <th>Direction</th>
                  <th>Counterparty</th>
                  <th className="num">Amount</th>
                  <th>Occurred</th>
                  <th>Memo</th>
                </tr>
              </thead>
              <tbody>
                {transactions.map((t) => {
                  const occurred = formatRelative(t.occurredAt);
                  return (
                    <tr key={t.id} id={`ev-${t.id}`} className={highlightedId === t.id ? 'highlighted' : ''}>
                      <td>
                        <span className="badge badge-neutral">{t.direction === 'in' ? 'In' : 'Out'}</span>
                      </td>
                      <td>{t.counterpartyName}</td>
                      <td className="num nowrap">{formatMoney(t.amountMinor, t.currency)}</td>
                      <td className="nowrap" title={occurred.title}>
                        {occurred.text}
                      </td>
                      <td className="summary-cell">{t.memo ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            )}
          </section>

          {alert.clusterId && (
            <section className="network-panel">
              <h3>Network</h3>
              {!cluster && <p>Loading…</p>}
              {cluster && (
                <>
                  <p>
                    Cluster status: <strong>{humanize(cluster.status)}</strong> (policy v{cluster.policyVersion}, detected{' '}
                    {formatDateTime(cluster.detectedAt)})
                  </p>
                  <ClusterGraph cluster={cluster} />
                  <h4>Features</h4>
                  <table className="data-table">
                    <tbody>
                      {Object.entries(cluster.features).map(([key, value]) => (
                        <tr key={key}>
                          <td>{evidenceLabel(key)}</td>
                          <td className="num">{String(value)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <label className="field-label">
                    Note (required, min {MIN_NOTE_LENGTH} characters)
                    <textarea value={clusterNote} onChange={(e) => setClusterNote(e.target.value)} rows={2} />
                  </label>
                  {clusterWarning && <p className="error-banner">{clusterWarning}</p>}
                  <div className="button-row action-group" role="group" aria-label="Ring decision actions">
                    <button
                      type="button"
                      onClick={() => runClusterDecision('confirm')}
                      disabled={busy || cluster.status === 'confirmed'}
                    >
                      Confirm
                    </button>
                    <ConfirmButton
                      label="Dismiss"
                      confirmLabel="Confirm dismiss"
                      disabled={busy || cluster.status === 'dismissed'}
                      onConfirm={() => runClusterDecision('dismiss')}
                    />
                  </div>
                </>
              )}
            </section>
          )}
        </div>

        <div className="case-col-right">
          <section className="ai-panel">
            <h3>AI analysis</h3>
            {!analysis && <p className="muted">No analysis yet.</p>}
            {analysis && (
              <>
                {!analysis.validated && <p className="rejected-banner">REJECTED — this analysis failed validation</p>}
                <p className="muted">
                  Model: {analysis.model} (prompt v{analysis.promptVersion})
                </p>
                <blockquote className="memo-narrative">{analysis.narrative}</blockquote>
                <div className="memo-factors">
                  <div className="factor-col">
                    <h4>Risk factors</h4>
                    <ul>
                      {analysis.riskFactors.map((f, i) => (
                        <li key={i}>
                          {f.factor} <EvidenceChips ids={f.evidenceIds} onPick={jumpTo} />
                        </li>
                      ))}
                    </ul>
                  </div>
                  <div className="factor-col">
                    <h4>Mitigating factors</h4>
                    <ul>
                      {analysis.mitigatingFactors.map((f, i) => (
                        <li key={i}>
                          {f.factor} <EvidenceChips ids={f.evidenceIds} onPick={jumpTo} />
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
                <div className="recommendation-row">
                  <strong>Recommendation:</strong>
                  <span className={`pill pill-${analysis.recommendation}`}>{humanize(analysis.recommendation)}</span>
                  <span className="muted">Advisory only — AI cannot clear alerts.</span>
                </div>
                <p className="muted">{analysis.confidenceNote}</p>
              </>
            )}
            <div className="button-row">
              <button
                type="button"
                className="btn-secondary"
                onClick={runInvestigate}
                disabled={busy || !canRerun}
                title={canRerun ? 'Ask the agent to re-investigate this case with current data' : 'This case is already decided; re-run applies to cases waiting for an officer'}
              >
                Re-run investigation
              </button>
              {!canRerun && <span className="muted">Case already decided — re-run applies to cases waiting for an officer.</span>}
            </div>
          </section>

          <section className="screening-panel">
            <h3>Screening</h3>
            {screening.length === 0 && <p className="muted">No screening results.</p>}
            {screening.map((s) => (
              <div key={s.subjectId} className="screening-item">
                <p className="screening-head">
                  <strong>{s.name}</strong>
                  <span className="badge badge-neutral">{humanize(s.reviewStatus)}</span>
                  <span className="muted">
                    best score {Math.round(s.bestScore * 100) / 100}% · {s.provider}
                  </span>
                </p>
                {s.candidates.length > 0 && (
                  <ul>
                    {s.candidates.map((c, i) => (
                      <li key={i}>
                        {c.listedName} ({c.listId}) — {c.score}%{c.program ? ` — ${c.program}` : ''}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ))}
          </section>

          <section>
            <h3>Timeline</h3>
            <ul className="timeline">
              {timeline.map((ev) => {
                const when = formatRelative(ev.createdAt);
                return (
                  <li key={ev.id}>
                    <details>
                      <summary>
                        <span className="timeline-actor">{ev.actor}</span>
                        <span>
                          {humanize(ev.action)} <span className="muted">({ev.entity})</span>
                        </span>
                        <span className="timeline-time" title={when.title}>
                          {when.text}
                        </span>
                      </summary>
                      <pre>{JSON.stringify(ev.details ?? {}, null, 2)}</pre>
                    </details>
                  </li>
                );
              })}
            </ul>
          </section>
        </div>
      </div>

      {theCase && theCase.disposition === 'escalated' && (
        <section className="sar-editor">
          <h3>SAR draft</h3>
          <label className="field-label">
            Draft text
            <textarea className="mono" value={sarDraft} onChange={(e) => setSarDraft(e.target.value)} rows={10} />
          </label>
          <p className="sar-meta">
            <span>{sarDraft.length} characters</span>
          </p>
          <div className="button-row">
            <button type="button" onClick={saveSar} disabled={busy}>
              Save
            </button>
          </div>
          <label className="field-label">
            Approve/reject note (required, min {MIN_NOTE_LENGTH} characters)
            <textarea value={sarNote} onChange={(e) => setSarNote(e.target.value)} rows={2} />
          </label>
          {sarWarning && <p className="error-banner">{sarWarning}</p>}
          <div className="button-row action-group" role="group" aria-label="SAR decision actions">
            <ConfirmButton
              label="Approve"
              confirmLabel="Confirm approve"
              disabled={busy}
              onConfirm={() => decideSar('approve')}
            />
            <button type="button" className="btn-danger" onClick={() => decideSar('reject')} disabled={busy}>
              Reject
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
