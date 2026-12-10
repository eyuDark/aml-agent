import { useCallback, useEffect, useState } from 'react';
import { api, type AlertFilters } from '../api.js';
import type { AlertListItem, Severity } from '../../../server/src/api/contract.js';
import { formatDateTime, formatSla, humanize } from '../format.js';

const STATUS_OPTIONS = ['open', 'investigating', 'escalated'] as const;
const SEVERITY_OPTIONS: Severity[] = ['high', 'medium', 'low'];
const REFRESH_MS = 10000;

function goToAlert(id: string) {
  window.location.hash = `#/alerts/${id}`;
}

export default function QueuePage() {
  const [alerts, setAlerts] = useState<AlertListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<string[]>([]);
  const [rule, setRule] = useState('');
  const [severity, setSeverity] = useState('');
  const [needsOfficerOnly, setNeedsOfficerOnly] = useState(false);

  const load = useCallback(() => {
    const filters: AlertFilters = { status: statusFilter, rule: rule.trim() || undefined, severity: severity || undefined };
    api
      .listAlerts(filters)
      .then((data) => {
        setAlerts(data);
        setError(null);
      })
      .catch((e: Error) => setError(e.message));
  }, [statusFilter, rule, severity]);

  useEffect(() => {
    load();
    // shortcut: plain polling, not a websocket push — fine at 10s for a single-officer demo
    const timer = setInterval(load, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  function toggleStatus(s: string) {
    setStatusFilter((prev) => (prev.includes(s) ? prev.filter((x) => x !== s) : [...prev, s]));
  }

  // human_review is a disposition, not an AlertStatus, so the API has no query param for it —
  // filter the already-fetched page client-side instead of sending it to the server.
  const visibleAlerts = needsOfficerOnly ? (alerts ?? []).filter((a) => a.disposition === 'human_review') : (alerts ?? []);

  return (
    <div>
      <h2>Alert Queue</h2>
      {error && <p className="error-banner">{error}</p>}
      <div className="filters">
        <fieldset>
          <legend>Status</legend>
          {STATUS_OPTIONS.map((s) => (
            <label key={s} className="checkbox-label">
              <input type="checkbox" checked={statusFilter.includes(s)} onChange={() => toggleStatus(s)} />
              {s}
            </label>
          ))}
        </fieldset>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={needsOfficerOnly}
            onChange={(e) => setNeedsOfficerOnly(e.target.checked)}
          />
          Needs officer only
        </label>
        <label className="field-label">
          Rule
          <input value={rule} onChange={(e) => setRule(e.target.value)} placeholder="rule id" />
        </label>
        <label className="field-label">
          Severity
          <select value={severity} onChange={(e) => setSeverity(e.target.value)}>
            <option value="">All</option>
            {SEVERITY_OPTIONS.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </label>
      </div>

      {alerts === null ? (
        <p>Loading…</p>
      ) : (
        <table className="data-table queue-table">
          <thead>
            <tr>
              <th>Priority</th>
              <th>Severity</th>
              <th>Rule</th>
              <th>Customer</th>
              <th>Summary</th>
              <th>Status</th>
              <th>Disposition</th>
              <th>SLA</th>
              <th>Created</th>
            </tr>
          </thead>
          <tbody>
            {visibleAlerts.length === 0 && (
              <tr>
                <td colSpan={9}>No alerts match these filters.</td>
              </tr>
            )}
            {visibleAlerts.map((a) => {
              const sla = formatSla(a.slaDueAt);
              return (
                <tr
                  key={a.id}
                  className="clickable-row"
                  tabIndex={0}
                  role="link"
                  aria-label={`Open case for alert: ${a.summary}`}
                  onClick={() => goToAlert(a.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      goToAlert(a.id);
                    }
                  }}
                >
                  <td>{a.priority}</td>
                  <td>
                    <span className={`badge badge-${a.severity}`}>{a.severity}</span>
                  </td>
                  <td>{a.ruleId}</td>
                  <td>{a.customerName}</td>
                  <td>{a.summary}</td>
                  <td>{humanize(a.status)}</td>
                  <td>
                    {a.disposition === 'human_review' ? (
                      <span className="badge badge-needs-officer">Needs officer</span>
                    ) : a.disposition ? (
                      humanize(a.disposition)
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className={sla.overdue ? 'sla-overdue' : ''}>
                    {sla.overdue && <span aria-hidden="true">⚠ </span>}
                    {sla.text}
                  </td>
                  <td>{formatDateTime(a.createdAt)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
