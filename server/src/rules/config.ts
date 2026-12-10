// Versioned rule configuration. Thresholds are configuration values, not regulatory figures.
import { z } from 'zod';
import { toMinor } from '../domain/types.js';

export const StructuringConfig = z.object({
  /** Monitoring threshold deposits are kept just under. */
  thresholdMinor: z.number().int().positive(),
  /** A deposit counts if it is within this % below the threshold. */
  bandPct: z.number().positive().max(50),
  windowHours: z.number().positive(),
  minCount: z.number().int().min(2),
});

export const VelocityConfig = z.object({
  /** Fire when 24h volume exceeds this multiple of the baseline daily average. */
  multiplier: z.number().positive(),
  windowHours: z.number().positive(),
  baselineDays: z.number().int().positive(),
  /** Customers with less history than this are skipped (no reliable baseline). */
  minHistoryDays: z.number().int().nonnegative(),
  /** Absolute floor so tiny accounts don't alert on tiny spikes. */
  minVolumeMinor: z.number().int().nonnegative(),
});

export const PassThroughConfig = z.object({
  minInboundMinor: z.number().int().positive(),
  /** Fire when outflows within the window reach this % of the inbound amount. */
  outflowPct: z.number().positive().max(100),
  windowHours: z.number().positive(),
});

export type StructuringConfig = z.infer<typeof StructuringConfig>;
export type VelocityConfig = z.infer<typeof VelocityConfig>;
export type PassThroughConfig = z.infer<typeof PassThroughConfig>;

export interface RuleConfigs {
  structuring: { version: number; config: StructuringConfig };
  velocity_spike: { version: number; config: VelocityConfig };
  rapid_pass_through: { version: number; config: PassThroughConfig };
}

export const DEFAULT_RULE_CONFIGS: RuleConfigs = {
  structuring: {
    version: 1,
    config: { thresholdMinor: toMinor(1000, 'USDC'), bandPct: 10, windowHours: 48, minCount: 3 },
  },
  velocity_spike: {
    version: 1,
    config: { multiplier: 5, windowHours: 24, baselineDays: 30, minHistoryDays: 30, minVolumeMinor: toMinor(2500, 'USDC') },
  },
  rapid_pass_through: {
    version: 1,
    config: { minInboundMinor: toMinor(500, 'USDC'), outflowPct: 80, windowHours: 24 },
  },
};

export const CONFIG_SCHEMAS = {
  structuring: StructuringConfig,
  velocity_spike: VelocityConfig,
  rapid_pass_through: PassThroughConfig,
} as const;
