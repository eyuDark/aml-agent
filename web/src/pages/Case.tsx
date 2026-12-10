import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import type { AlertDetail, DecisionRequest } from '../../../server/src/api/contract.js';
import { formatDateTime, formatMoney, formatSla, humanize } from '../format.js';

const MIN_NOTE_LENGTH = 5;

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

export default function CasePage({ id }: { id: string }) {
  const [data, setData] = useState<AlertDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [decisionNote, setDecisionNote] = useState('');
  const [decisionWarning, setDecisionWarning] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sarDraft, setSarDraft] = useState('');
  const [sarNote, setSarNote] = useState('');
  const [sarWarning, setSarWarning] = useState<string | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  function load() {
    api
      .getAlert(id)
      .then((d) => {
        setData(d);
        setSarDraft(d.case?.sarDraft ?? '');
        setError(null);
      })
      .catch((e: Error) => setError(e.message));
  }

  useEffect(() => {
    setData(null);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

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
        load();
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  function runInvestigate() {
    setBusy(true);
    api
      .investigate(id)
      .then(load)
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  function saveSar() {
    if (!data?.case) return;
    setBusy(true);
    api
      .updateSar(data.case.id, { sarDraft })
      .then(load)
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
        load();
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }

  if (error && !data) {
    return (
      <div>
        <p className="error-banner">{error}</p>
      </div>
    );
  }
  if (!data) return <p>Loading…</p>;

  const { alert, customer, case: theCase, transactions, analysis, screening, timeline } = data;
  const sla = formatSla(alert.slaDueAt);
  const otherAlerts = theCase?.alerts.filter((a) => a.id !== id) ?? [];

  return (
    <div className="case-view">
      {error && <p className="error-banner">{error}</p>}

      <section className="case-header">
        <h2>{alert.summary}</h2>
        <div className="case-header-meta">
          <span className={`badge badge-${alert.severity}`}>{alert.severity}</span>
          <span>Status: {humanize(alert.status)}</span>
          <span>
            Case disposition:{' '}
            {theCase ? (
              theCase.disposition === 'human_review' ? (
                <span className="badge badge-needs-officer">Needs officer</span>
              ) : (
                humanize(theCase.disposition)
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
        <p>
          Customer: {customer.name} ({customer.segment}, onboarding risk {customer.onboardingRisk}
          {customer.employerName ? `, employer: ${customer.employerName}` : ''})
        </p>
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

      <section>
        <h3>Evidence</h3>
        <dl className="evidence-grid">
          {Object.entries(alert.evidence).map(([key, value]) => (
            <div key={key} id={`ev-${key}`} className={highlightedId === key ? 'evidence-row highlighted' : 'evidence-row'}>
              <dt>{key}</dt>
              <dd>{typeof value === 'string' ? value : JSON.stringify(value)}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section>
        <h3>Transactions</h3>
        <table className="data-table">
          <thead>
            <tr>
              <th>Direction</th>
              <th>Counterparty</th>
              <th>Amount</th>
              <th>Occurred</th>
              <th>Memo</th>
            </tr>
          </thead>
          <tbody>
            {transactions.map((t) => (
              <tr key={t.id} id={`ev-${t.id}`} className={highlightedId === t.id ? 'highlighted' : ''}>
                <td>{t.direction === 'in' ? 'In' : 'Out'}</td>
                <td>{t.counterpartyName}</td>
                <td>{formatMoney(t.amountMinor, t.currency)}</td>
                <td>{formatDateTime(t.occurredAt)}</td>
                <td>{t.memo ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="ai-panel">
        <h3>AI analysis</h3>
        {!analysis && <p>No analysis yet.</p>}
        {analysis && (
          <>
            {!analysis.validated && <p className="rejected-banner">REJECTED — this analysis failed validation</p>}
            <p>
              Model: {analysis.model} (prompt v{analysis.promptVersion})
            </p>
            <p>{analysis.narrative}</p>
            <h4>Risk factors</h4>
            <ul>
              {analysis.riskFactors.map((f, i) => (
                <li key={i}>
                  {f.factor} <EvidenceChips ids={f.evidenceIds} onPick={jumpTo} />
                </li>
              ))}
            </ul>
            <h4>Mitigating factors</h4>
            <ul>
              {analysis.mitigatingFactors.map((f, i) => (
                <li key={i}>
                  {f.factor} <EvidenceChips ids={f.evidenceIds} onPick={jumpTo} />
                </li>
              ))}
            </ul>
            <p>
              Recommendation: <strong>{humanize(analysis.recommendation)}</strong> — advisory only, AI cannot clear
              alerts.
            </p>
            <p className="muted">{analysis.confidenceNote}</p>
          </>
        )}
        <button type="button" onClick={runInvestigate} disabled={busy}>
          Re-run investigation
        </button>
      </section>

      <section className="screening-panel">
        <h3>Screening</h3>
        {screening.length === 0 && <p>No screening results.</p>}
        {screening.map((s) => (
          <div key={s.subjectId} className="screening-item">
            <p>
              {s.name} — best score {Math.round(s.bestScore * 100) / 100}% — {humanize(s.reviewStatus)} ({s.provider})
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
          {timeline.map((ev) => (
            <li key={ev.id}>
              <details>
                <summary>
                  {formatDateTime(ev.createdAt)} — {ev.actor} — {ev.action} ({ev.entity})
                </summary>
                <pre>{JSON.stringify(ev.details ?? {}, null, 2)}</pre>
              </details>
            </li>
          ))}
        </ul>
      </section>

      <section className="actions-panel">
        <h3>Actions</h3>
        <label className="field-label">
          Note (required, min {MIN_NOTE_LENGTH} characters)
          <textarea value={decisionNote} onChange={(e) => setDecisionNote(e.target.value)} rows={3} />
        </label>
        {decisionWarning && <p className="error-banner">{decisionWarning}</p>}
        <div className="button-row">
          <button type="button" onClick={() => runDecision('clear')} disabled={busy}>
            Clear
          </button>
          <button type="button" onClick={() => runDecision('escalate')} disabled={busy}>
            Escalate
          </button>
          <button type="button" onClick={() => runDecision('reopen')} disabled={busy}>
            Reopen
          </button>
        </div>
      </section>

      {theCase && theCase.disposition === 'escalated' && (
        <section className="sar-editor">
          <h3>SAR draft</h3>
          <label className="field-label">
            Draft text
            <textarea value={sarDraft} onChange={(e) => setSarDraft(e.target.value)} rows={8} />
          </label>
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
          <div className="button-row">
            <button type="button" onClick={() => decideSar('approve')} disabled={busy}>
              Approve
            </button>
            <button type="button" onClick={() => decideSar('reject')} disabled={busy}>
              Reject
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
