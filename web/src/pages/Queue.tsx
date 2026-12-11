import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type AlertFilters } from '../api.js';
import type { AlertListItem, Severity } from '../../../server/src/api/contract.js';
import { formatRelative, formatSla, humanize, RULES, ruleInfo } from '../format.js';

const STATUS_OPTIONS = ['open', 'investigating', 'escalated'] as const;
const SEVERITY_OPTIONS: Severity[] = ['high', 'medium', 'low'];
const SEVERITY_WEIGHT: Record<Severity, number> = { high: 3, medium: 2, low: 1 };
const REFRESH_MS = 10000;
const SKELETON_ROWS = 6;

function goToAlert(id: string) {
  window.location.hash = `#/alerts/${id}`;
}

function formatClock(d: Date): string {
  return d.toLocaleTimeString([], { hour12: false });
}

export default function QueuePage() {
  const [alerts, setAlerts] = useState<AlertListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<string[]>([]);
  const [rule, setRule] = useState('');
  const [severity, setSeverity] = useState('');
  const [needsOfficerOnly, setNeedsOfficerOnly] = useState(false);
  const [search, setSearch] = useState('');
  const [lastRefreshed, setLastRefreshed] = useState<Date | null>(null);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const rowRefs = useRef<(HTMLTableRowElement | null)[]>([]);

  const load = useCallback(() => {
    const filters: AlertFilters = { status: statusFilter, rule: rule.trim() || undefined, severity: severity || undefined };
    api
      .listAlerts(filters)
      .then((data) => {
        setAlerts(data);
        setError(null);
        setLastRefreshed(new Date());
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
  const q = search.trim().toLowerCase();
  const visibleAlerts = (alerts ?? []).filter(
    (a) =>
      (!needsOfficerOnly || a.disposition === 'human_review') &&
      (!q || [a.customerId, a.customerName, a.id, a.caseId ?? '', a.ruleId, a.summary].some((f) => f.toLowerCase().includes(q))),
  );

  function onTableKeyDown(e: React.KeyboardEvent) {
    if (visibleAlerts.length === 0) return;
    if (e.key === 'j' || e.key === 'ArrowDown') {
      e.preventDefault();
      setFocusedIndex((i) => {
        const next = Math.min(i + 1, visibleAlerts.length - 1);
        rowRefs.current[next]?.focus();
        return next;
      });
    } else if (e.key === 'k' || e.key === 'ArrowUp') {
      e.preventDefault();
      setFocusedIndex((i) => {
        const next = Math.max(i - 1, 0);
        rowRefs.current[next]?.focus();
        return next;
      });
    } else if (e.key === 'Enter' || e.key === ' ') {
      const a = visibleAlerts[focusedIndex];
      if (a) {
        e.preventDefault();
        goToAlert(a.id);
      }
    }
  }

  return (
    <div>
      <h2>Alert Queue</h2>
      {error && (
        <p className="error-banner">
          {error}
          <button type="button" onClick={load}>
            Retry
          </button>
        </p>
      )}
      <div className="filters">
        <label className="field-label">
          Search
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="cus_046, name, alert or case id…"
            aria-label="Search alerts by customer, alert, case, rule or summary"
          />
        </label>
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
          <select value={rule} onChange={(e) => setRule(e.target.value)}>
            <option value="">All</option>
            {Object.entries(RULES).map(([id, r]) => (
              <option key={id} value={id} title={r.description}>
                {r.label}
              </option>
            ))}
          </select>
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

      <p className="queue-meta" aria-live="polite">
        <span>{visibleAlerts.length} alert{visibleAlerts.length === 1 ? '' : 's'}</span>
        <span>{lastRefreshed ? `Last refreshed ${formatClock(lastRefreshed)}` : ' '}</span>
      </p>

      {alerts === null ? (
        <table className="data-table">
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
            {Array.from({ length: SKELETON_ROWS }).map((_, i) => (
              <tr key={i} aria-hidden="true">
                {Array.from({ length: 9 }).map((__, j) => (
                  <td key={j}>
                    <span className="skeleton-block" style={{ width: j === 4 ? '90%' : '60%' }} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <table className="data-table" onKeyDown={onTableKeyDown}>
          <thead>
            <tr>
              <th className="num" title="Risk score × severity weight (* = unscored, default 50)">
                Priority
              </th>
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
                <td colSpan={9}>
                  <div className="empty-state">No alerts match these filters.</div>
                </td>
              </tr>
            )}
            {visibleAlerts.map((a, i) => {
              const sla = formatSla(a.slaDueAt);
              const created = formatRelative(a.createdAt);
              return (
                <tr
                  key={a.id}
                  ref={(el) => {
                    rowRefs.current[i] = el;
                  }}
                  className="clickable-row"
                  tabIndex={i === focusedIndex ? 0 : -1}
                  role="link"
                  aria-label={`Open case for alert: ${a.summary}`}
                  onClick={() => goToAlert(a.id)}
                  onFocus={() => setFocusedIndex(i)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      goToAlert(a.id);
                    }
                  }}
                >
                  <td
                    className="num"
                    title={`Priority = risk score (${a.riskScore ?? '50, default when unscored'}) × severity weight (${SEVERITY_WEIGHT[a.severity]})`}
                  >
                    <div>{a.priority}</div>
                    <div className="cell-sub">
                      {a.riskScore ?? '50*'} × {SEVERITY_WEIGHT[a.severity]}
                    </div>
                  </td>
                  <td>
                    <span className={`badge badge-${a.severity}`}>{a.severity}</span>
                  </td>
                  <td className="nowrap" title={ruleInfo(a.ruleId).description}>
                    {ruleInfo(a.ruleId).label}
                  </td>
                  <td className="nowrap">{a.customerName}</td>
                  <td className="summary-cell" title={a.summary}>
                    {a.summary}
                  </td>
                  <td>
                    <span className="badge badge-neutral nowrap">{humanize(a.status)}</span>
                  </td>
                  <td>
                    {a.disposition === 'human_review' ? (
                      <span className="badge badge-needs-officer">Needs officer</span>
                    ) : a.disposition ? (
                      <span className="badge badge-neutral">{humanize(a.disposition)}</span>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td className={sla.overdue ? 'nowrap sla-overdue' : 'nowrap'}>
                    {sla.overdue && <span aria-hidden="true">⚠ </span>}
                    {sla.text}
                  </td>
                  <td className="nowrap" title={created.title}>{created.text}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
