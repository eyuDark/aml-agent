import type {
  AlertListItem,
  AlertDetail,
  DecisionRequest,
  SarUpdateRequest,
  PipelineHealth,
  RetryRequest,
  ApiError,
} from '../../server/src/api/contract.js';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  if (!res.ok) {
    let message = res.statusText || `Request failed (${res.status})`;
    try {
      const body = (await res.json()) as ApiError;
      if (body?.error) message = body.error;
    } catch {
      // body wasn't JSON; keep statusText
    }
    throw new Error(message);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export interface AlertFilters {
  status?: string[];
  rule?: string;
  severity?: string;
}

function buildQuery(filters: AlertFilters): string {
  const params = new URLSearchParams();
  if (filters.status?.length) params.set('status', filters.status.join(','));
  if (filters.rule) params.set('rule', filters.rule);
  if (filters.severity) params.set('severity', filters.severity);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

export const api = {
  listAlerts: (filters: AlertFilters = {}) => request<AlertListItem[]>(`/api/alerts${buildQuery(filters)}`),
  getAlert: (id: string) => request<AlertDetail>(`/api/alerts/${id}`),
  decide: (id: string, body: DecisionRequest) =>
    request<unknown>(`/api/alerts/${id}/decision`, { method: 'POST', body: JSON.stringify(body) }),
  investigate: (id: string) => request<unknown>(`/api/alerts/${id}/investigate`, { method: 'POST' }),
  updateSar: (caseId: string, body: SarUpdateRequest) =>
    request<unknown>(`/api/cases/${caseId}/sar`, { method: 'PATCH', body: JSON.stringify(body) }),
  pipelineHealth: () => request<PipelineHealth>('/api/pipeline/health'),
  pipelineRetry: (body: RetryRequest) =>
    request<unknown>('/api/pipeline/retry', { method: 'POST', body: JSON.stringify(body) }),
};
