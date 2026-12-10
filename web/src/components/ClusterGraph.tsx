import type { ClusterView } from '../../../server/src/api/contract.js';
import { riskBand } from '../format.js';

// Plain SVG, no graph library (M9 constraint). Simple deterministic layout: members on an inner
// circle, their counterparties on an outer ring, evenly spaced by index.
const WIDTH = 640;
const HEIGHT = 420;
const CENTER = { x: WIDTH / 2, y: HEIGHT / 2 };
const MEMBER_RING_R = 95;
const COUNTERPARTY_RING_R = 175;
const MEMBER_R = 20;
const COUNTERPARTY_R = 9;

function ring(count: number, radius: number): { x: number; y: number }[] {
  return Array.from({ length: count }, (_, i) => {
    const angle = (2 * Math.PI * i) / count - Math.PI / 2;
    return { x: CENTER.x + radius * Math.cos(angle), y: CENTER.y + radius * Math.sin(angle) };
  });
}

function truncate(label: string, max: number): string {
  return label.length > max ? `${label.slice(0, max - 1)}…` : label;
}

export default function ClusterGraph({ cluster }: { cluster: ClusterView }) {
  const members = cluster.nodes.filter((n) => n.kind === 'customer');
  const counterparties = cluster.nodes.filter((n) => n.kind === 'counterparty');
  const memberPositions = ring(members.length, MEMBER_RING_R);
  const cpPositions = ring(counterparties.length, COUNTERPARTY_RING_R);
  const posById = new Map<string, { x: number; y: number }>([
    ...members.map((n, i): [string, { x: number; y: number }] => [n.id, memberPositions[i]!]),
    ...counterparties.map((n, i): [string, { x: number; y: number }] => [n.id, cpPositions[i]!]),
  ]);

  const summary = `Cluster graph: ${members.length} member${members.length === 1 ? '' : 's'}, ${counterparties.length} counterpart${
    counterparties.length === 1 ? 'y' : 'ies'
  }, ${cluster.edges.length} connection${cluster.edges.length === 1 ? '' : 's'}.`;

  return (
    <div className="cluster-graph-wrap">
      <svg role="img" aria-label={summary} width={WIDTH} height={HEIGHT} viewBox={`0 0 ${WIDTH} ${HEIGHT}`} className="cluster-graph">
        <title>{summary}</title>
        {cluster.edges.map((e, i) => {
          const a = posById.get(e.source);
          const b = posById.get(e.target);
          if (!a || !b) return null;
          const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          return (
            <g key={i}>
              <line
                x1={a.x}
                y1={a.y}
                x2={b.x}
                y2={b.y}
                stroke={e.kind === 'identifier' ? 'var(--color-muted)' : 'var(--color-accent)'}
                strokeWidth={e.kind === 'payment' ? 2 : 1.5}
                strokeDasharray={e.kind === 'identifier' ? '4 3' : undefined}
              />
              <text x={mid.x} y={mid.y} fontSize={9} textAnchor="middle" fill="var(--color-text)">
                {e.label}
              </text>
            </g>
          );
        })}
        {counterparties.map((n) => {
          const p = posById.get(n.id)!;
          return (
            <g key={n.id}>
              <circle cx={p.x} cy={p.y} r={COUNTERPARTY_R} fill="#c7c9cc" stroke="var(--color-muted)" />
              <text x={p.x} y={p.y + COUNTERPARTY_R + 11} fontSize={9} textAnchor="middle" fill="var(--color-text)">
                {truncate(n.label, 14)}
              </text>
            </g>
          );
        })}
        {members.map((n) => {
          const p = posById.get(n.id)!;
          return (
            <g key={n.id}>
              <circle cx={p.x} cy={p.y} r={MEMBER_R} fill={`var(--color-risk-${riskBand(n.riskScore)})`} stroke="var(--color-text)" />
              <text x={p.x} y={p.y + 4} fontSize={11} fontWeight={700} textAnchor="middle" fill="#fff">
                {n.riskScore ?? '—'}
              </text>
              <text x={p.x} y={p.y - MEMBER_R - 6} fontSize={10} textAnchor="middle" fill="var(--color-text)">
                {truncate(n.label, 16)}
              </text>
            </g>
          );
        })}
      </svg>
      <ul className="cluster-legend">
        <li>
          <span className="legend-swatch" style={{ background: 'var(--color-risk-low)' }} /> Member, risk &lt;40
        </li>
        <li>
          <span className="legend-swatch" style={{ background: 'var(--color-risk-medium)' }} /> Member, risk 40–69
        </li>
        <li>
          <span className="legend-swatch" style={{ background: 'var(--color-risk-high)' }} /> Member, risk ≥70
        </li>
        <li>
          <span className="legend-swatch" style={{ background: 'var(--color-risk-none)' }} /> Member, no score
        </li>
        <li>
          <span className="legend-swatch legend-swatch-cp" /> Counterparty
        </li>
        <li>— — Shared identifier</li>
        <li>—— Payment</li>
      </ul>
    </div>
  );
}
