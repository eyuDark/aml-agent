import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';
import type { PipelineHealth } from '../../../server/src/api/contract.js';
import { formatDateTime } from '../format.js';

export default function PipelinePage() {
  const [health, setHealth] = useState<PipelineHealth | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);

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
    api
      .pipelineRetry({ queue, jobKey })
      .then(load)
      .catch((e: Error) => setError(e.message))
      .finally(() => setRetrying(null));
  }

  if (!health) {
    return (
      <div>
        <h2>Pipeline Health</h2>
        {error && <p className="error-banner">{error}</p>}
        {!error && <p>Loading…</p>}
      </div>
    );
  }

  return (
    <div>
      <h2>Pipeline Health</h2>
      {error && <p className="error-banner">{error}</p>}

      <section>
        <h3>Queues</h3>
        <table className="data-table">
          <thead>
            <tr>
              <th>Queue</th>
              <th>Queued</th>
              <th>Running</th>
              <th>Succeeded</th>
              <th>Dead-lettered</th>
            </tr>
          </thead>
          <tbody>
            {health.queues.map((q) => (
              <tr key={q.queue}>
                <td>{q.queue}</td>
                <td>{q.queued}</td>
                <td>{q.running}</td>
                <td>{q.succeeded}</td>
                <td>{q.deadLettered}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section>
        <h3>Dead-lettered jobs</h3>
        {health.deadLettered.length === 0 ? (
          <p>None.</p>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Queue</th>
                <th>Job key</th>
                <th>Attempts</th>
                <th>Last error</th>
                <th>Updated</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {health.deadLettered.map((d) => (
                <tr key={`${d.queue}:${d.jobKey}`}>
                  <td>{d.queue}</td>
                  <td>{d.jobKey}</td>
                  <td>{d.attempts}</td>
                  <td>{d.lastError ?? '—'}</td>
                  <td>{formatDateTime(d.updatedAt)}</td>
                  <td>
                    <button type="button" onClick={() => retry(d.queue, d.jobKey)} disabled={retrying === d.jobKey}>
                      {retrying === d.jobKey ? 'Retrying…' : 'Retry'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section>
        <h3>Webhooks</h3>
        <table className="data-table">
          <thead>
            <tr>
              <th>Received</th>
              <th>Processed</th>
              <th>Ignored</th>
              <th>Failed</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>{health.webhooks.received}</td>
              <td>{health.webhooks.processed}</td>
              <td>{health.webhooks.ignored}</td>
              <td>{health.webhooks.failed}</td>
            </tr>
          </tbody>
        </table>
      </section>
    </div>
  );
}
