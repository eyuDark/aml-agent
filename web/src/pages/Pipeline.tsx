import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import type { PipelineHealth } from '../../../server/src/api/contract.js';
import { formatRelative } from '../format.js';

export default function PipelinePage() {
  const [health, setHealth] = useState<PipelineHealth | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);
  const [retriedMessage, setRetriedMessage] = useState<string | null>(null);

  const load = useCallback(() => {
    api
      .pipelineHealth()
      .then((data) => {
        setHealth(data);
        setError(null);
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  function retry(queue: string, jobKey: string) {
    setRetrying(jobKey);
    setRetriedMessage(null);
    api
      .pipelineRetry({ queue, jobKey })
      .then(() => {
        setRetriedMessage(`Retry queued for ${jobKey}.`);
        load();
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setRetrying(null));
  }

  if (!health) {
    return (
      <div>
        <h2>Pipeline Health</h2>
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

  return (
    <div>
      <h2>Pipeline Health</h2>
      {error && (
        <p className="error-banner">
          {error}
          <button type="button" onClick={load}>
            Retry
          </button>
        </p>
      )}
      {retriedMessage && (
        <p className="status-message" role="status" aria-live="polite">
          {retriedMessage}
        </p>
      )}

      <section>
        <h3>Queues</h3>
        <div className="stat-cards">
          {health.queues.map((q) => (
            <div className="stat-card" key={q.queue}>
              <h4>{q.queue} queue</h4>
              <div className="stat-card-row">
                <div className="stat-card-mini">
                  <span className="stat-card-value">{q.queued}</span>
                  <span className="stat-card-label">Queued</span>
                </div>
                <div className="stat-card-mini">
                  <span className="stat-card-value">{q.running}</span>
                  <span className="stat-card-label">Running</span>
                </div>
                <div className="stat-card-mini">
                  <span className="stat-card-value">{q.succeeded}</span>
                  <span className="stat-card-label">Succeeded</span>
                </div>
                <div className={q.deadLettered > 0 ? 'stat-card-mini is-dead' : 'stat-card-mini'}>
                  <span className="stat-card-value">{q.deadLettered}</span>
                  <span className="stat-card-label">Dead-lettered</span>
                </div>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section>
        <h3>Dead-lettered jobs</h3>
        {health.deadLettered.length === 0 ? (
          <div className="empty-state">None — nothing stuck.</div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Queue</th>
                <th>Job key</th>
                <th className="num">Attempts</th>
                <th>Last error</th>
                <th>Updated</th>
                <th>
                  <span className="sr-only">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {health.deadLettered.map((d) => {
                const updated = formatRelative(d.updatedAt);
                return (
                  <tr key={`${d.queue}:${d.jobKey}`}>
                    <td>{d.queue}</td>
                    <td className="mono-cell">{d.jobKey}</td>
                    <td className="num">{d.attempts}</td>
                    <td className="error-cell">{d.lastError ?? '—'}</td>
                    <td className="nowrap" title={updated.title}>
                      {updated.text}
                    </td>
                    <td>
                      <button type="button" onClick={() => retry(d.queue, d.jobKey)} disabled={retrying === d.jobKey}>
                        {retrying === d.jobKey ? 'Retrying…' : 'Retry'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <section>
        <h3>Webhooks</h3>
        <div className="stat-cards">
          <div className="stat-card">
            <div className="stat-card-row">
              <div className="stat-card-mini">
                <span className="stat-card-value">{health.webhooks.received}</span>
                <span className="stat-card-label">Received</span>
              </div>
              <div className="stat-card-mini">
                <span className="stat-card-value">{health.webhooks.processed}</span>
                <span className="stat-card-label">Processed</span>
              </div>
              <div className="stat-card-mini">
                <span className="stat-card-value">{health.webhooks.ignored}</span>
                <span className="stat-card-label">Ignored</span>
              </div>
              <div className={health.webhooks.failed > 0 ? 'stat-card-mini is-dead' : 'stat-card-mini'}>
                <span className="stat-card-value">{health.webhooks.failed}</span>
                <span className="stat-card-label">Failed</span>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
