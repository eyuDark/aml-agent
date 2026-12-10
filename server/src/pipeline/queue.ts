import type { Db } from '../db/index.js';

export type QueueName = 'detect' | 'screen' | 'network' | 'score' | 'investigate' | 'notify';

export interface JobQueue {
  /** `key` makes the job idempotent: a key that already succeeded is not run again. */
  enqueue(queue: QueueName, payload: unknown, opts: { key: string }): Promise<void>;
}

export interface WorkerContext {
  db: Db;
  queue: JobQueue;
}

export type Worker = (payload: any, ctx: WorkerContext) => Promise<void>;

export interface DetectPayload {
  customerId: string;
  /** Point-in-time evaluation; omitted = all stored history. */
  asOf?: string;
}

export interface ScreenPayload {
  customerId: string;
}

export interface NetworkPayload {
  customerId: string;
}

export interface ScorePayload {
  customerId: string;
}
