import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const PROVIDER_ID = "codex-direct";
export const PROVIDER_DESCRIPTION = "Managed by the Codex Direct plugin";
export const MAX_MODELS = 1000;

export const applyModelSyncCatalogRpc = defineRpc({
  name: "codex-direct.apply-model-sync-catalog-v1",
  input: z.object({}),
  output: z.object({ changed: z.boolean() }),
});

export const CLOSED_INTERVAL_OPTIONS = [10, 15, 20, 30] as const;
export const OPEN_STRATEGY_OPTIONS = ["30m", "60m", "120m", "hook_only"] as const;

export const errorCodeSchema = z.enum([
  "REVISION_CONFLICT", "INVALID_BASE_URL", "INVALID_API_KEY", "API_KEY_REQUIRED_FOR_NEW_URL",
  "UNCONFIGURED_CREDENTIALS", "PROVIDER_CONFLICT", "CONFIG_FAILED", "STORAGE_FAILED", "INVALID_AUTO_SYNC",
]);

export type ErrorCode = z.output<typeof errorCodeSchema>;
export type ErrorKind = "conflict" | "baseUrl" | "apiKey" | "general";

export const ERROR_CODE_KIND: Record<ErrorCode, ErrorKind> = {
  REVISION_CONFLICT: "conflict",
  INVALID_BASE_URL: "baseUrl",
  INVALID_API_KEY: "apiKey",
  API_KEY_REQUIRED_FOR_NEW_URL: "apiKey",
  UNCONFIGURED_CREDENTIALS: "general",
  PROVIDER_CONFLICT: "general",
  CONFIG_FAILED: "general",
  STORAGE_FAILED: "general",
  INVALID_AUTO_SYNC: "general",
};

// The host preserves message strings across RPC, including this code prefix.
export class OperationError extends Error {
  readonly code: ErrorCode;
  readonly userMessage: string;

  constructor(code: ErrorCode, userMessage: string) {
    super(`[${PROVIDER_ID}:${code}] ${userMessage}`);
    this.name = "OperationError";
    this.code = code;
    this.userMessage = userMessage;
  }
}

export const modelIdSchema = z.string().min(1).max(256).regex(/^\S+$/u).regex(/^[^\u0000-\u001f\u007f]+$/u);

export const modelSchema = z.object({
  id: modelIdSchema,
  label: z.string().min(1).max(256),
});

export const catalogRefreshRpc = defineRpc({
  name: "codex-direct.catalog-refresh-v1",
  input: z.object({}).strict(),
  output: z.object({
    available: z.boolean(),
    error: z.string().nullable(),
    models: z.array(modelSchema),
  }),
});

export const closedIntervalMinutesSchema = z.union([
  z.literal(10),
  z.literal(15),
  z.literal(20),
  z.literal(30),
]);

export const openStrategySchema = z.enum(OPEN_STRATEGY_OPTIONS);

export const activeWindowSchema = z.object({
  enabled: z.boolean().default(false),
  startHour: z.number().int().min(0).max(23).default(9),
  endHour: z.number().int().min(0).max(23).default(23),
}).strict().refine(
  (window) => !window.enabled || window.startHour !== window.endHour,
  { message: "探测时间段的开始时间与结束时间不能相同。" },
);

export const autoSyncConfigSchema = z.object({
  enabled: z.boolean().default(false),
  closedIntervalMinutes: closedIntervalMinutesSchema.default(15),
  openStrategy: openStrategySchema.default("60m"),
  activeWindow: activeWindowSchema.default({ enabled: false, startHour: 9, endHour: 23 }),
  notifyOnOpen: z.boolean().default(true),
  notifyOnCatalogChange: z.boolean().default(false),
  hookSelfHeal: z.boolean().default(true),
}).strict();

export type ClosedIntervalMinutes = z.output<typeof closedIntervalMinutesSchema>;
export type OpenStrategy = z.output<typeof openStrategySchema>;
export type ActiveWindowConfig = z.output<typeof activeWindowSchema>;
export type AutoSyncConfig = z.output<typeof autoSyncConfigSchema>;

export function defaultAutoSyncConfig(): AutoSyncConfig {
  return {
    enabled: false,
    closedIntervalMinutes: 15,
    openStrategy: "60m",
    activeWindow: { enabled: false, startHour: 9, endHour: 23 },
    notifyOnOpen: true,
    notifyOnCatalogChange: false,
    hookSelfHeal: true,
  };
}

export const probeOutcomeKindSchema = z.enum([
  "open",
  "not_modified",
  "closed",
  "rate_limited",
  "auth_error",
  "transient_error",
  "config_conflict",
]);
export type ProbeOutcomeKind = z.output<typeof probeOutcomeKindSchema>;

export const schedulerModeSchema = z.enum([
  "disabled",
  "unconfigured",
  "watching_closed",
  "watching_open",
  "open_hook_only",
  "outside_window",
  "backing_off",
  "paused",
]);
export type SchedulerMode = z.output<typeof schedulerModeSchema>;

export const syncRuntimeSchema = z.object({
  etag: z.string().nullable().default(null),
  lastModified: z.string().nullable().default(null),
  lastProbeKind: probeOutcomeKindSchema.nullable().default(null),
  lastAutoProbeAt: z.string().nullable().default(null),
  consecutiveFailures: z.number().int().min(0).default(0),
  backoffUntil: z.string().nullable().default(null),
  pausedReason: z.string().nullable().default(null),
});
export type SyncRuntime = z.output<typeof syncRuntimeSchema>;

export function defaultSyncRuntime(): SyncRuntime {
  return {
    etag: null,
    lastModified: null,
    lastProbeKind: null,
    lastAutoProbeAt: null,
    consecutiveFailures: 0,
    backoffUntil: null,
    pausedReason: null,
  };
}

export const syncStatusSchema = z.object({
  syncing: z.boolean(),
  schedulerMode: schedulerModeSchema,
  nextProbeAt: z.string().nullable(),
  lastProbeKind: probeOutcomeKindSchema.nullable(),
  lastAutoProbeAt: z.string().nullable(),
  consecutiveFailures: z.number().int().min(0),
  backoffUntil: z.string().nullable(),
  pausedReason: z.string().nullable(),
  hostTimeZone: z.string(),
});
export type SyncStatus = z.output<typeof syncStatusSchema>;

export function defaultSyncStatus(overrides: Partial<SyncStatus> = {}): SyncStatus {
  return {
    syncing: false,
    schedulerMode: "disabled",
    nextProbeAt: null,
    lastProbeKind: null,
    lastAutoProbeAt: null,
    consecutiveFailures: 0,
    backoffUntil: null,
    pausedReason: null,
    hostTimeZone: "UTC",
    ...overrides,
  };
}

export const stateFieldsSchema = z.object({
  revision: z.string(),
  baseUrl: z.string(),
  phase: z.enum(["unconfigured", "unverified", "checking", "available", "unavailable"]),
  checkedAt: z.string().nullable(),
  error: z.string().nullable(),
  models: z.array(modelSchema).max(MAX_MODELS),
  autoSync: autoSyncConfigSchema.default(defaultAutoSyncConfig),
});

export const statusSchema = stateFieldsSchema.extend({
  hasApiKey: z.boolean(),
  providerId: z.literal(PROVIDER_ID),
  sync: syncStatusSchema,
});

export const apiKeyInputSchema = z.string().regex(/^[^\r\n\u0000]*$/, "API Key 不能包含换行或空字符。").trim().max(8192, "API Key 不能超过 8192 个字符。");

export const saveInputSchema = z.object({
  revision: z.string(),
  baseUrl: z.string().trim().min(1, "请填写 API 基础地址。").max(2048, "API 基础地址不能超过 2048 个字符。"),
  apiKey: apiKeyInputSchema.optional(),
}).strict();

export const statusRpc = defineRpc({ name: "codex-direct.status", input: z.object({}), output: statusSchema });
export const saveRpc = defineRpc({ name: "codex-direct.save", input: saveInputSchema, output: statusSchema });
export const fetchRpc = defineRpc({
  name: "codex-direct.fetch-models",
  input: z.object({ revision: z.string() }).strict(),
  output: statusSchema,
});
export const updateAutoSyncRpc = defineRpc({
  name: "codex-direct.update-auto-sync",
  input: autoSyncConfigSchema,
  output: statusSchema,
});
export const statusSubscription = defineSubscription({
  name: "codex-direct.status-stream",
  input: z.object({}),
  event: statusSchema,
});

export type Model = z.output<typeof modelSchema>;
export type Status = z.output<typeof statusSchema>;
export type SaveInput = z.output<typeof saveInputSchema>;
