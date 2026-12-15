import { randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginNotificationSendInput } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  OperationError,
  PROVIDER_DESCRIPTION,
  PROVIDER_ID,
  apiKeyInputSchema,
  autoSyncConfigSchema,
  defaultSyncRuntime,
  type AutoSyncConfig,
  type ErrorCode,
  type Model,
  type SaveInput,
  type SchedulerMode,
  type Status,
} from "../shared/contracts";
import { normalizeSavedBaseUrl } from "../shared/endpoint";
import { CatalogError, normalizeBaseUrl, probeModels, type ProbeResult } from "./catalog";
import {
  buildRemoteBaseModels,
  codexExecutable,
  expectedCommandForModel,
  extractEffectiveProviderModels,
  isAllowedProviderCommand,
  mergeProviderCatalog,
  resolveDefaultModelId,
  sameProviderCatalog,
  type ProviderModelEntry,
  type PublishedModel,
} from "./catalog-merge";
import {
  MIN_AUTO_PROBE_COOLDOWN_MS,
  OPEN_STRATEGY_MS,
  canRunAutoProbeNow,
  computeBackoffMs,
  computeScheduleDecision,
  detectHostTimeZone,
  isWithinActiveWindow,
  type ScheduleDecision,
} from "./scheduler";
import type { State, Store } from "./store";
import { PROFILE_API_KEY, type CodexProfile } from "./profile";
import { readCodexThinkingOptions, type ThinkingOptions } from "./thinking-options";
import type { ResolvedCatalog } from "./model-sync";

export type ConfigApi = PaseoApi["config"];
export type ProbeFn = (
  baseUrl: string,
  apiKey: string,
  options: { signal: AbortSignal; timeoutMs?: number; etag?: string | null; lastModified?: string | null },
) => Promise<ProbeResult>;
export type WithBackgroundConfigFn = <Result>(work: (config: ConfigApi) => Promise<Result>) => Promise<Result>;
export type NotifyFn = (input: PluginNotificationSendInput) => Promise<unknown>;

export interface DirectServiceOptions {
  profile?: Pick<CodexProfile, "write"> & Partial<Pick<CodexProfile, "launchArgs">>;
  resolveModels?: (models: readonly ProviderModelEntry[]) => Promise<ProviderModelEntry[] | ResolvedCatalog | null>;
  probe?: ProbeFn;
  readThinkingOptions?: () => Promise<ThinkingOptions>;
  withBackgroundConfig?: WithBackgroundConfigFn;
  notify?: NotifyFn;
  now?: () => number;
  random?: () => number;
  hostTimeZone?: string;
  hookProbeTimeoutMs?: number;
  cooldownMs?: number;
  minTimerDelayMs?: number;
}

const MAX_TIMER_CHUNK_MS = 24 * 60 * 60_000;
const DEFAULT_HOOK_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_MIN_TIMER_DELAY_MS = 3_000;
const TRANSIENT_DISABLE_THRESHOLD = 2;

const providerSchema = z.object({
  extends: z.string().optional(),
  enabled: z.boolean().optional(),
  description: z.string().optional(),
  command: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  models: z.array(z.unknown()).optional(),
  additionalModels: z.array(z.unknown()).optional(),
});
type Provider = z.output<typeof providerSchema>;

type ProbeSource = "manual" | "auto" | "hook_self_heal" | "hook_turn_failed";

interface StatusSubscriber {
  config: ConfigApi;
  push: (status: Status) => Promise<void>;
  signal: AbortSignal;
  inFlight: boolean;
  dirty: boolean;
}

export class ConfigError extends Error {
  constructor(message: string, readonly code: Extract<ErrorCode, "PROVIDER_CONFLICT" | "CONFIG_FAILED"> = "CONFIG_FAILED") {
    super(message);
  }
}

function sameModels(left: readonly Model[], right: readonly Model[]): boolean {
  return left.length === right.length && left.every((model, index) => model.id === right[index]?.id && model.label === right[index]?.label);
}

function latestProbeTimestamp(state: Pick<State, "checkedAt" | "syncRuntime">): string | null {
  const checked = state.checkedAt ? Date.parse(state.checkedAt) : Number.NaN;
  const auto = state.syncRuntime.lastAutoProbeAt ? Date.parse(state.syncRuntime.lastAutoProbeAt) : Number.NaN;
  if (!Number.isNaN(checked) && !Number.isNaN(auto)) {
    return checked >= auto ? state.checkedAt : state.syncRuntime.lastAutoProbeAt;
  }
  if (!Number.isNaN(checked)) return state.checkedAt;
  if (!Number.isNaN(auto)) return state.syncRuntime.lastAutoProbeAt;
  return null;
}

function toPublicModels(models: readonly Pick<ProviderModelEntry, "id" | "label">[]): Model[] {
  return models.map((model) => ({ id: model.id, label: model.label }));
}

function providerConfig(state: State, enabled: boolean, models: readonly ProviderModelEntry[], profileArgs?: readonly string[], executable?: string) {
  // Capability metadata belongs to Model Sync and the Codex catalog. Paseo's
  // provider schema only supports picker fields and can discard other fields.
  const effectiveModels = enabled ? models.map(({ metadata: _metadata, ...model }) => model) : [];
  const defaultModelId = enabled ? resolveDefaultModelId(effectiveModels) : null;
  return {
    extends: "codex" as const,
    label: "Codex · Direct",
    description: PROVIDER_DESCRIPTION,
    enabled,
    command: expectedCommandForModel(defaultModelId, profileArgs, state.reviewModelId, executable),
    env: { [PROFILE_API_KEY]: state.apiKey },
    models: effectiveModels,
    additionalModels: [],
  };
}

function matchesProviderConnection(provider: Provider | undefined, state: State): boolean {
  return Boolean(
    provider
    && provider.enabled !== false
    && provider.extends === "codex"
    && provider.description === PROVIDER_DESCRIPTION
    && provider.env?.[PROFILE_API_KEY] === state.apiKey,
  );
}

function matchesLegacyProviderConnection(provider: Provider | undefined, state: State): boolean {
  return Boolean(provider?.enabled !== false && provider?.extends === "codex"
    && provider.description === PROVIDER_DESCRIPTION
    && provider.env?.OPENAI_BASE_URL === state.baseUrl && provider.env?.OPENAI_API_KEY === state.apiKey);
}

function inspectActiveProvider(
  provider: Provider | undefined,
  state: State,
  profileArgs?: readonly string[],
): { valid: true; models: ProviderModelEntry[] } | { valid: false; models: [] } {
  if (!matchesProviderConnection(provider, state)) {
    return { valid: false, models: [] };
  }
  const extracted = extractEffectiveProviderModels(provider);
  if (!extracted.ok || extracted.models.length === 0) {
    return { valid: false, models: [] };
  }
  const allowedCommand = isAllowedProviderCommand(provider?.command, [
    ...extracted.models.map((model) => model.id),
    state.models[0]?.id,
    state.publishedModels?.[0]?.id,
    state.publishedCommandModelId,
  ], profileArgs, state.reviewModelId);
  if (!allowedCommand) {
    return { valid: false, models: [] };
  }
  return { valid: true, models: extracted.models };
}

function matchesAppliedProvider(
  provider: Provider | undefined,
  state: State,
  expected: ReturnType<typeof providerConfig>,
): boolean {
  if (!matchesProviderConnection(provider, state)) return false;
  if (JSON.stringify(provider?.command) !== JSON.stringify(expected.command)) return false;
  if (provider?.additionalModels?.length) return false;
  const extracted = extractEffectiveProviderModels(provider);
  return extracted.ok && sameProviderCatalog(extracted.models, expected.models);
}

function previousRemoteBaseline(state: State): { previousBase: PublishedModel[]; previousBaseHasThinking: boolean } {
  if (state.publishedModels !== undefined) {
    return { previousBase: state.publishedModels, previousBaseHasThinking: true };
  }
  return {
    previousBase: state.models.map((model, index) => ({
      id: model.id,
      label: model.label,
      isDefault: index === 0,
    })),
    previousBaseHasThinking: false,
  };
}

function baseIntervalMsFor(state: State): number {
  if (state.phase === "available" && state.autoSync.openStrategy !== "hook_only") {
    return OPEN_STRATEGY_MS[state.autoSync.openStrategy];
  }
  return state.autoSync.closedIntervalMinutes * 60_000;
}

export function publicStatus(
  state: State,
  runtimeView: {
    syncing: boolean;
    schedulerMode: SchedulerMode;
    nextProbeAt: string | null;
    hostTimeZone: string;
  },
): Status {
  const {
    apiKey: _apiKey,
    syncRuntime,
    publishedModels: _publishedModels,
    publishedCommandModelId: _publishedCommandModelId,
    reviewModelId: _reviewModelId,
    ...rest
  } = state;
  return {
    ...rest,
    hasApiKey: Boolean(state.apiKey),
    providerId: PROVIDER_ID,
    sync: {
      syncing: runtimeView.syncing,
      schedulerMode: runtimeView.schedulerMode,
      nextProbeAt: runtimeView.nextProbeAt,
      lastProbeKind: syncRuntime.lastProbeKind,
      lastAutoProbeAt: syncRuntime.lastAutoProbeAt,
      consecutiveFailures: syncRuntime.consecutiveFailures,
      backoffUntil: syncRuntime.backoffUntil,
      pausedReason: syncRuntime.pausedReason,
      hostTimeZone: runtimeView.hostTimeZone,
    },
  };
}

export class DirectService {
  private pending: Promise<unknown> = Promise.resolve();
  private readonly lifetime = new AbortController();
  private readonly subscribers = new Set<StatusSubscriber>();
  private readonly probe: ProbeFn;
  private readonly profile?: DirectServiceOptions["profile"];
  private readonly resolveModels?: DirectServiceOptions["resolveModels"];
  private readonly readThinkingOptions: () => Promise<ThinkingOptions>;
  private readonly withBackgroundConfig?: WithBackgroundConfigFn;
  private readonly notify?: NotifyFn;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly hostTimeZone: string;
  private readonly hookProbeTimeoutMs: number;
  private readonly cooldownMs: number;
  private readonly minTimerDelayMs: number;

  private closed = false;
  private started = false;
  private syncingSnapshot: State | undefined;
  private activeBackgroundAbort: AbortController | undefined;
  private scheduledDecision: ScheduleDecision | undefined;
  private scheduleKey: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastAppliedFingerprint: string | undefined;

  constructor(private readonly store: Store, options: DirectServiceOptions = {}) {
    this.profile = options.profile;
    this.resolveModels = options.resolveModels;
    this.probe = options.probe ?? ((baseUrl, apiKey, probeOptions) => probeModels(baseUrl, apiKey, {
      ...probeOptions,
      now: options.now,
    }));
    this.readThinkingOptions = options.readThinkingOptions ?? readCodexThinkingOptions;
    this.withBackgroundConfig = options.withBackgroundConfig;
    this.notify = options.notify;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.hostTimeZone = options.hostTimeZone ?? detectHostTimeZone();
    this.hookProbeTimeoutMs = options.hookProbeTimeoutMs ?? DEFAULT_HOOK_PROBE_TIMEOUT_MS;
    this.cooldownMs = options.cooldownMs ?? MIN_AUTO_PROBE_COOLDOWN_MS;
    this.minTimerDelayMs = options.minTimerDelayMs ?? DEFAULT_MIN_TIMER_DELAY_MS;
  }

  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    void this.queue(async () => {
      if (this.closed) return;
      try {
        const state = await this.store.read();
        this.reconcileSchedule(state);
        if (state.phase === "available" && this.profile && this.withBackgroundConfig) {
          await this.withConfig(undefined, (config) => this.publishCachedCatalog(state, config, false));
        }
      } catch {
        // Ignore storage read failure at startup; RPC calls will surface it cleanly.
      }
    });
  }

  close(): Promise<unknown> {
    this.closed = true;
    this.clearTimer();
    this.subscribers.clear();
    this.lifetime.abort();
    return this.pending;
  }

  subscribe(config: ConfigApi, push: (status: Status) => Promise<void>, signal: AbortSignal): void {
    if (this.closed || signal.aborted) return;
    const subscriber: StatusSubscriber = { config, push, signal, inFlight: false, dirty: false };
    this.subscribers.add(subscriber);
    signal.addEventListener("abort", () => {
      this.subscribers.delete(subscriber);
    }, { once: true });
    void this.flushSubscriber(subscriber);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private queue<Result>(operation: () => Promise<Result>): Promise<Result> {
    const next = this.pending.then(operation);
    this.pending = next.catch(() => undefined);
    return next;
  }

  private scheduleFingerprint(state: State): string {
    return JSON.stringify([
      state.revision,
      state.phase,
      Boolean(state.baseUrl && state.apiKey),
      state.checkedAt,
      state.autoSync,
      state.syncRuntime.lastAutoProbeAt,
      state.syncRuntime.backoffUntil,
      state.syncRuntime.pausedReason,
    ]);
  }

  private computeRuntimeView(state: State, syncing: boolean): {
    syncing: boolean;
    schedulerMode: SchedulerMode;
    nextProbeAt: string | null;
    hostTimeZone: string;
  } {
    const key = this.scheduleFingerprint(state);
    const nowMs = this.now();
    let decision = this.scheduleKey === key ? this.scheduledDecision : undefined;
    if (!decision) {
      decision = computeScheduleDecision({
        nowMs,
        phase: state.phase,
        hasCredentials: Boolean(state.baseUrl && state.apiKey),
        checkedAt: state.checkedAt,
        autoSync: state.autoSync,
        syncRuntime: state.syncRuntime,
      }, this.random);
      this.scheduledDecision = decision;
      this.scheduleKey = key;
    }

    let mode = decision.mode;
    if (decision.nextProbeAt) {
      const nextMs = Date.parse(decision.nextProbeAt);
      const backoffMs = state.syncRuntime.backoffUntil ? Date.parse(state.syncRuntime.backoffUntil) : Number.NaN;
      const inWindow = isWithinActiveWindow(new Date(nowMs), state.autoSync.activeWindow);
      if (!inWindow) {
        mode = !Number.isNaN(backoffMs) && backoffMs >= nextMs ? "backing_off" : "outside_window";
      } else if (!Number.isNaN(backoffMs) && backoffMs > nowMs) {
        mode = "backing_off";
      } else {
        mode = state.phase === "available" ? "watching_open" : "watching_closed";
      }
    }

    return {
      syncing,
      schedulerMode: mode,
      nextProbeAt: decision.nextProbeAt,
      hostTimeZone: this.hostTimeZone,
    };
  }

  private reconcileSchedule(state: State, forceRecompute = false): void {
    this.clearTimer();
    if (this.closed || this.lifetime.signal.aborted) return;

    const key = this.scheduleFingerprint(state);
    if (forceRecompute || this.scheduleKey !== key || !this.scheduledDecision) {
      this.scheduledDecision = computeScheduleDecision({
        nowMs: this.now(),
        phase: state.phase,
        hasCredentials: Boolean(state.baseUrl && state.apiKey),
        checkedAt: state.checkedAt,
        autoSync: state.autoSync,
        syncRuntime: state.syncRuntime,
      }, this.random);
      this.scheduleKey = key;
    }

    if (!this.started || !this.scheduledDecision.nextProbeAt) return;
    const delayMs = Math.max(this.minTimerDelayMs, Date.parse(this.scheduledDecision.nextProbeAt) - this.now());
    const chunkMs = Math.min(delayMs, MAX_TIMER_CHUNK_MS);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.closed || this.lifetime.signal.aborted) return;
      const remaining = this.scheduledDecision?.nextProbeAt
        ? Date.parse(this.scheduledDecision.nextProbeAt) - this.now()
        : 0;
      if (remaining > 500) {
        void this.queue(async () => {
          if (this.closed) return;
          const latest = await this.store.read().catch(() => null);
          if (latest) this.reconcileSchedule(latest);
        });
        return;
      }
      void this.runScheduledProbe();
    }, chunkMs);
    this.timer.unref?.();
  }

  private notifySubscribers(): void {
    if (this.closed || this.subscribers.size === 0) return;
    for (const subscriber of [...this.subscribers]) {
      if (subscriber.signal.aborted) {
        this.subscribers.delete(subscriber);
        continue;
      }
      void this.flushSubscriber(subscriber);
    }
  }

  private async flushSubscriber(subscriber: StatusSubscriber): Promise<void> {
    if (subscriber.inFlight) {
      subscriber.dirty = true;
      return;
    }
    subscriber.inFlight = true;
    try {
      do {
        subscriber.dirty = false;
        if (this.closed || subscriber.signal.aborted) break;
        const snapshot = await this.status(subscriber.config).catch(() => null);
        if (!snapshot || this.closed || subscriber.signal.aborted) break;
        await subscriber.push(snapshot).catch(() => undefined);
      } while (subscriber.dirty && !this.closed && !subscriber.signal.aborted);
    } finally {
      subscriber.inFlight = false;
      if (subscriber.signal.aborted) this.subscribers.delete(subscriber);
    }
  }

  private async readState(): Promise<State> {
    try {
      return await this.store.read();
    } catch {
      throw new OperationError("STORAGE_FAILED", "无法读取本地插件状态，请检查状态文件权限或格式。");
    }
  }

  private async writeState(state: State): Promise<void> {
    try {
      await this.store.write(state);
    } catch {
      throw new OperationError("STORAGE_FAILED", "无法写入本地插件状态，请检查磁盘空间或权限后重试。");
    }
  }

  private async readProvider(config: ConfigApi): Promise<Provider | undefined> {
    try {
      const provider = (await config.get()).config.providers?.[PROVIDER_ID];
      return provider === undefined ? undefined : providerSchema.parse(provider);
    } catch {
      throw new ConfigError("无法读取 Paseo 供应商配置。");
    }
  }

  private async apply(
    config: ConfigApi,
    state: State,
    enabled: boolean,
    models?: readonly ProviderModelEntry[],
  ): Promise<void> {
    const current = await this.readProvider(config);
    if (current && current.description !== PROVIDER_DESCRIPTION) {
      throw new ConfigError("codex-direct 已被其他配置占用，插件不会覆盖它。", "PROVIDER_CONFLICT");
    }
    const nextModels = enabled
      ? (models ?? buildRemoteBaseModels(state.models, await this.readThinkingOptions()))
      : [];
    const nextProvider = this.providerConfig(state, enabled, nextModels, current?.command);
    if (enabled) await this.writeProfile(state, nextModels);
    try {
      await config.patch({ providers: { [PROVIDER_ID]: nextProvider } });
    } catch {
      throw new ConfigError("无法更新 Paseo 供应商配置，请重新获取模型。");
    }
    const applied = await this.readProvider(config);
    if (enabled ? !matchesAppliedProvider(applied, state, nextProvider) : applied?.enabled !== false) {
      throw new ConfigError("Paseo 配置未按预期生效，请检查是否有其他插件在修改该供应商。");
    }
    if (!enabled) {
      this.lastAppliedFingerprint = undefined;
    }
  }

  private providerConfig(state: State, enabled: boolean, models: readonly ProviderModelEntry[], command?: readonly string[]) {
    return providerConfig(state, enabled, models, this.profile?.launchArgs?.(state.baseUrl), codexExecutable(command));
  }

  private async writeProfile(state: State, models: readonly ProviderModelEntry[]): Promise<void> {
    if (!this.profile) return;
    try {
      await this.profile.write(state.baseUrl, models, state.reviewModelId);
    } catch (error) {
      const message = error instanceof Error && error.message.includes("已存在且由用户管理")
        ? error.message
        : "无法写入 Codex Direct 的独立 Profile 或模型目录，请检查文件权限与格式。";
      throw new ConfigError(message);
    }
  }

  private async resolveEffectiveModels(baseline: readonly ProviderModelEntry[]): Promise<{ models: ProviderModelEntry[]; reviewModelId?: string } | null> {
    let resolved: ProviderModelEntry[] | ResolvedCatalog | null;
    try {
      resolved = await this.resolveModels?.(baseline) ?? null;
    } catch {
      throw new ConfigError("无法从 Model Sync 读取模型目录，请检查插件状态和模型设置后重试。");
    }
    const catalog: { models: ProviderModelEntry[]; reviewModelId?: string } | null =
      Array.isArray(resolved) ? { models: resolved } : resolved;
    if (catalog?.models.length === 0) {
      throw new ConfigError("Model Sync 的规则隐藏了所有模型，请保留至少一个模型。");
    }
    if (catalog?.reviewModelId && !catalog.models.some((model) => model.id === catalog.reviewModelId)) {
      throw new ConfigError("Model Sync 的审查模型不在当前目录中，请选择可用模型或跟随默认模型。");
    }
    return catalog;
  }

  private async publishCachedCatalog(state: State, config: ConfigApi, requireModelSync: boolean): Promise<boolean> {
    const current = await this.readProvider(config);
    if (!matchesProviderConnection(current, state) && !matchesLegacyProviderConnection(current, state)) return false;
    const baseline = state.publishedModels ?? buildRemoteBaseModels(state.models, await this.readThinkingOptions());
    const resolved = await this.resolveEffectiveModels(baseline);
    if (requireModelSync && !resolved) throw new ConfigError("Model Sync 的模型目录接口不可用。");
    const existing = extractEffectiveProviderModels(current);
    const models = resolved?.models ?? (existing.ok && existing.models.length ? existing.models : baseline);
    const next = { ...state, reviewModelId: resolved ? resolved.reviewModelId : state.reviewModelId };
    const expected = this.providerConfig(next, true, models, current?.command);
    if (matchesAppliedProvider(current, state, expected)) {
      await this.writeProfile(next, models);
      if (next.reviewModelId !== state.reviewModelId) await this.writeState(next);
      return false;
    }
    await this.apply(config, next, true, models);
    if (next.reviewModelId !== state.reviewModelId) await this.writeState(next);
    this.notifySubscribers();
    return true;
  }

  applyModelSyncCatalog(config: ConfigApi): Promise<boolean> {
    return this.queue(async () => {
      const state = await this.readState();
      return state.phase === "available" && this.publishCachedCatalog(state, config, true);
    });
  }

  private async withConfig<Result>(
    provided: ConfigApi | undefined,
    work: (config: ConfigApi) => Promise<Result>,
  ): Promise<Result> {
    if (provided) return work(provided);
    if (!this.withBackgroundConfig) {
      throw new ConfigError("无法连接本地 Paseo 配置服务。");
    }
    try {
      return await this.withBackgroundConfig(work);
    } catch (error) {
      if (error instanceof ConfigError) throw error;
      throw new ConfigError("无法更新 Paseo 供应商配置，请重新获取模型。");
    }
  }

  private sendNotification(input: PluginNotificationSendInput): void {
    if (!this.notify || this.closed) return;
    void this.notify(input).catch(() => undefined);
  }

  status(config: ConfigApi): Promise<Status> {
    if (this.syncingSnapshot) {
      return this.statusFromSyncingSnapshot(this.syncingSnapshot, config);
    }
    return this.queue(() => this.readStatus(config));
  }

  private async statusFromSyncingSnapshot(snapshot: State, config: ConfigApi): Promise<Status> {
    if (snapshot.phase === "available") {
      try {
        const inspection = inspectActiveProvider(await this.readProvider(config), snapshot, this.profile?.launchArgs?.(snapshot.baseUrl));
        if (inspection.valid) {
          const visibleState: State = { ...snapshot, models: toPublicModels(inspection.models) };
          return publicStatus(visibleState, this.computeRuntimeView(snapshot, true));
        }
      } catch {
        // Fall back to the in-memory snapshot during an in-flight non-destructive probe.
      }
    }
    return publicStatus(snapshot, this.computeRuntimeView(snapshot, true));
  }

  private async readStatus(config: ConfigApi): Promise<Status> {
    const state = await this.readState();
    if (state.phase === "checking") {
      const interrupted: State = {
        ...state,
        phase: "unavailable",
        models: [],
        error: "上次获取已中断，请手动重新获取模型。",
      };
      return publicStatus(interrupted, this.computeRuntimeView(interrupted, false));
    }
    if (state.phase === "available") {
      try {
        const inspection = inspectActiveProvider(await this.readProvider(config), state, this.profile?.launchArgs?.(state.baseUrl));
        if (!inspection.valid) {
          const drifted: State = {
            ...state,
            phase: "unavailable",
            models: [],
            error: "供应商配置已被修改，请重新获取模型。",
          };
          return publicStatus(drifted, this.computeRuntimeView(drifted, false));
        }
        const effectiveState: State = { ...state, models: toPublicModels(inspection.models) };
        return publicStatus(effectiveState, this.computeRuntimeView(state, false));
      } catch (error) {
        const failed: State = {
          ...state,
          phase: "unavailable",
          models: [],
          error: error instanceof ConfigError ? error.message : "无法读取 Paseo 供应商配置。",
        };
        return publicStatus(failed, this.computeRuntimeView(failed, false));
      }
    }
    return publicStatus(state, this.computeRuntimeView(state, false));
  }

  save(input: SaveInput, config: ConfigApi): Promise<Status> {
    this.activeBackgroundAbort?.abort();
    return this.queue(async () => {
      const current = await this.readState();
      if (current.revision !== input.revision) {
        throw new OperationError("REVISION_CONFLICT", "配置已在其他窗口更新，请刷新后重试。");
      }
      let baseUrl: string;
      try {
        baseUrl = normalizeBaseUrl(input.baseUrl);
      } catch (error) {
        throw new OperationError("INVALID_BASE_URL", error instanceof CatalogError ? error.message : "BASE_URL 不是有效地址。");
      }
      if (input.apiKey !== undefined && !apiKeyInputSchema.safeParse(input.apiKey).success) {
        throw new OperationError("INVALID_API_KEY", "请填写有效 API Key。");
      }
      const typedKey = input.apiKey?.trim() ?? "";
      const apiKey = typedKey || current.apiKey;
      if (!apiKey || !apiKeyInputSchema.safeParse(apiKey).success) {
        throw new OperationError("INVALID_API_KEY", "请填写有效 API Key。");
      }
      const currentNormalizedBaseUrl = normalizeSavedBaseUrl(current.baseUrl);
      if (baseUrl !== currentNormalizedBaseUrl && !typedKey) {
        throw new OperationError("API_KEY_REQUIRED_FOR_NEW_URL", "更换 BASE_URL 时请重新填写 API Key，避免将原密钥发送到其他地址。");
      }
      if (baseUrl === currentNormalizedBaseUrl && apiKey === current.apiKey) return this.readStatus(config);
      const state: State = {
        revision: randomUUID(),
        baseUrl,
        apiKey,
        phase: "unverified",
        checkedAt: null,
        error: null,
        models: [],
        publishedModels: undefined,
        publishedCommandModelId: undefined,
        autoSync: current.autoSync,
        syncRuntime: defaultSyncRuntime(),
      };
      this.lastAppliedFingerprint = undefined;
      try {
        await this.apply(config, state, false);
      } catch (error) {
        if (error instanceof ConfigError) throw new OperationError(error.code, error.message);
        throw new OperationError("CONFIG_FAILED", "无法更新 Paseo 供应商配置，请重试。");
      }
      await this.writeState(state);
      this.reconcileSchedule(state, true);
      this.notifySubscribers();
      return publicStatus(state, this.computeRuntimeView(state, false));
    });
  }

  updateAutoSync(input: AutoSyncConfig, config: ConfigApi): Promise<Status> {
    return this.queue(async () => {
      const parsed = autoSyncConfigSchema.safeParse(input);
      if (!parsed.success) {
        throw new OperationError("INVALID_AUTO_SYNC", parsed.error.issues[0]?.message ?? "自动同步配置无效。");
      }
      const current = await this.readState();
      const nextState: State = { ...current, autoSync: parsed.data };
      await this.writeState(nextState);
      this.reconcileSchedule(nextState, true);
      this.notifySubscribers();
      return this.readStatus(config);
    });
  }

  fetch(revision: string, config: ConfigApi): Promise<Status> {
    this.activeBackgroundAbort?.abort();
    return this.queue(() => this.runProbe("manual", { revision, config }));
  }

  runScheduledProbe(): Promise<void> {
    return this.queue(async () => {
      try {
        await this.runProbe("auto", {});
      } catch {
        // Background timer ticks are best-effort; RPC calls surface storage errors directly.
      }
    });
  }

  verifyAfterTurnFailure(config: ConfigApi): Promise<void> {
    return this.queue(async () => {
      try {
        await this.runProbe("hook_turn_failed", { config });
      } catch {
        // Turn-failure verification is best-effort and must never disrupt daemon hooks.
      }
    });
  }

  async assertAvailable(
    config: ConfigApi,
    model?: string | null,
    options: { allowSelfHeal?: boolean } = {},
  ): Promise<void> {
    let current = await this.status(config);
    if (current.phase !== "available" && options.allowSelfHeal) {
      await this.queue(async () => {
        try {
          await this.runProbe("hook_self_heal", { config });
        } catch {
          // Fall back to the regular status validation below.
        }
      });
      current = await this.status(config);
    }
    if (current.phase !== "available") {
      throw new Error("Codex Direct 当前不可用，请在插件设置中手动获取模型。");
    }
    if (model && !current.models.some((entry) => entry.id === model)) {
      throw new Error("所选模型不在当前供应商列表中，请重新选择。");
    }
  }

  private async runProbe(
    source: ProbeSource,
    options: { revision?: string; config?: ConfigApi },
  ): Promise<Status> {
    const initial = await this.readState();
    const nowMs = this.now();

    if (source === "manual") {
      if (initial.revision !== options.revision) {
        throw new OperationError("REVISION_CONFLICT", "配置已更新，请刷新后重新获取模型。");
      }
      if (!initial.baseUrl || !initial.apiKey) {
        throw new OperationError("UNCONFIGURED_CREDENTIALS", "请先保存 BASE_URL 和 API Key。");
      }
    } else {
      if (!this.canExecuteNonManualProbe(source, initial, nowMs)) {
        if (source === "auto") this.reconcileSchedule(initial, true);
        return publicStatus(initial, this.computeRuntimeView(initial, false));
      }
    }

    // For manual fetches (or when config is already available), verify no foreign provider owns codex-direct before calling the supplier.
    if (source === "manual" && options.config) {
      const conflictStatus = await this.checkProviderConflictBeforeProbe(initial, options.config, nowMs);
      if (conflictStatus) return conflictStatus;
    }

    const useConditional = source !== "manual" && initial.phase === "available";
    const probeController = new AbortController();
    const onLifetimeAbort = () => probeController.abort();
    this.lifetime.signal.addEventListener("abort", onLifetimeAbort, { once: true });
    if (this.lifetime.signal.aborted) probeController.abort();
    if (source !== "manual") this.activeBackgroundAbort = probeController;

    this.syncingSnapshot = initial;
    this.notifySubscribers();

    let nextState: State = initial;
    let visibleModels: Model[] | undefined;
    try {
      const probeResult = await this.probe(initial.baseUrl, initial.apiKey, {
        signal: probeController.signal,
        ...(source === "hook_self_heal" ? { timeoutMs: this.hookProbeTimeoutMs } : {}),
        ...(useConditional ? { etag: initial.syncRuntime.etag, lastModified: initial.syncRuntime.lastModified } : {}),
      });
      if (source !== "manual" && probeController.signal.aborted && !this.lifetime.signal.aborted) {
        // Yielded to a user-initiated save/fetch without mutating state or counting as a failure.
        nextState = initial;
      } else if (this.lifetime.signal.aborted) {
        nextState = await this.handleProbeFailure(
          initial,
          source,
          options.config,
          { kind: "transient_error", cancelled: true, message: "获取已取消，请重新获取模型。" },
        );
      } else {
        const applied = await this.applyProbeOutcome(initial, source, options.config, probeResult);
        nextState = applied.state;
        visibleModels = applied.visibleModels;
      }
    } catch (error) {
      if (source !== "manual" && probeController.signal.aborted && !this.lifetime.signal.aborted) {
        nextState = initial;
      } else {
        const message = error instanceof CatalogError || error instanceof ConfigError
          ? error.message
          : "模型获取或 Paseo 配置更新失败，请重试。";
        nextState = await this.handleProbeFailure(
          initial,
          source,
          options.config,
          { kind: "transient_error", message },
        );
      }
    } finally {
      this.lifetime.signal.removeEventListener("abort", onLifetimeAbort);
      if (this.activeBackgroundAbort === probeController) this.activeBackgroundAbort = undefined;
      this.syncingSnapshot = undefined;
      this.reconcileSchedule(nextState, true);
      this.notifySubscribers();
    }

    const returnedState = visibleModels ? { ...nextState, models: visibleModels } : nextState;
    return publicStatus(returnedState, this.computeRuntimeView(nextState, false));
  }

  private canExecuteNonManualProbe(source: Exclude<ProbeSource, "manual">, state: State, nowMs: number): boolean {
    if (this.closed || this.lifetime.signal.aborted) return false;
    if (!state.baseUrl || !state.apiKey || state.phase === "unconfigured") return false;
    if (state.syncRuntime.pausedReason) return false;

    const backoffMs = state.syncRuntime.backoffUntil ? Date.parse(state.syncRuntime.backoffUntil) : Number.NaN;
    if (!Number.isNaN(backoffMs) && backoffMs > nowMs) return false;

    const lastTouch = latestProbeTimestamp(state);
    if (!canRunAutoProbeNow(nowMs, lastTouch, this.cooldownMs)) return false;

    if (source === "auto") {
      if (!state.autoSync.enabled) return false;
      if (state.phase === "available" && state.autoSync.openStrategy === "hook_only") return false;
      if (!isWithinActiveWindow(new Date(nowMs), state.autoSync.activeWindow)) return false;
      return true;
    }
    if (source === "hook_self_heal") {
      return state.autoSync.hookSelfHeal && state.phase !== "available";
    }
    return state.autoSync.hookSelfHeal && state.phase === "available";
  }

  private async checkProviderConflictBeforeProbe(
    initial: State,
    config: ConfigApi,
    nowMs: number,
  ): Promise<Status | null> {
    try {
      const current = await this.readProvider(config);
      if (current && current.description !== PROVIDER_DESCRIPTION) {
        const message = "codex-direct 已被其他配置占用，插件不会覆盖它。";
        const conflictState: State = {
          ...initial,
          phase: "unavailable",
          models: [],
          publishedModels: undefined,
          publishedCommandModelId: undefined,
          checkedAt: new Date(nowMs).toISOString(),
          error: message,
          syncRuntime: {
            ...initial.syncRuntime,
            etag: null,
            lastModified: null,
            lastProbeKind: "config_conflict",
            backoffUntil: null,
            pausedReason: message,
          },
        };
        try {
          await this.store.write(conflictState);
        } catch {
          conflictState.error += " 本地状态保存失败，请检查磁盘空间或权限。";
        }
        this.reconcileSchedule(conflictState, true);
        this.notifySubscribers();
        return publicStatus(conflictState, this.computeRuntimeView(conflictState, false));
      }
    } catch {
      // Allow readProvider failures to surface through apply if manual fetch proceeds.
    }
    return null;
  }

  private async applyProbeOutcome(
    initial: State,
    source: ProbeSource,
    providedConfig: ConfigApi | undefined,
    result: ProbeResult,
  ): Promise<{ state: State; visibleModels?: Model[] }> {
    const nowIso = new Date(this.now()).toISOString();
    const lastAutoProbeAt = source === "manual" ? initial.syncRuntime.lastAutoProbeAt : nowIso;

    if (result.kind === "not_modified") {
      const next: State = {
        ...initial,
        checkedAt: nowIso,
        error: null,
        syncRuntime: {
          ...initial.syncRuntime,
          etag: result.etag,
          lastModified: result.lastModified,
          lastProbeKind: "not_modified",
          lastAutoProbeAt,
          consecutiveFailures: 0,
          backoffUntil: null,
          pausedReason: null,
        },
      };
      await this.persistSafely(next);
      return { state: next };
    }

    if (result.kind === "open") {
      const thinkingOptions = await this.readThinkingOptions();
      const nextBase = buildRemoteBaseModels(result.models, thinkingOptions);
      const next: State = {
        ...initial,
        phase: "available",
        models: result.models,
        publishedModels: nextBase,
        checkedAt: nowIso,
        error: null,
        syncRuntime: {
          etag: result.etag,
          lastModified: result.lastModified,
          lastProbeKind: "open",
          lastAutoProbeAt,
          consecutiveFailures: 0,
          backoffUntil: null,
          pausedReason: null,
        },
      };

      const baseFingerprint = JSON.stringify({ baseUrl: next.baseUrl, apiKey: next.apiKey, nextBase });
      const needsConfigSync = source === "manual"
        || initial.phase !== "available"
        || !sameModels(initial.models, result.models)
        || this.lastAppliedFingerprint !== baseFingerprint;

      let enabledApplied = false;
      let visibleModels: Model[] | undefined;
      if (needsConfigSync) {
        try {
          await this.withConfig(providedConfig, async (config) => {
            const current = await this.readProvider(config);
            if (current && current.description !== PROVIDER_DESCRIPTION) {
              throw new ConfigError("codex-direct 已被其他配置占用，插件不会覆盖它。", "PROVIDER_CONFLICT");
            }

            const resolved = await this.resolveEffectiveModels(nextBase);
            let mergedModels: ProviderModelEntry[] = resolved?.models ?? nextBase;
            next.reviewModelId = resolved?.reviewModelId;
            if (!resolved && initial.phase === "available" &&
              (matchesProviderConnection(current, initial) || matchesLegacyProviderConnection(current, initial))) {
              const extracted = extractEffectiveProviderModels(current);
              if (extracted.ok && extracted.models.length > 0) {
                const { previousBase, previousBaseHasThinking } = previousRemoteBaseline(initial);
                mergedModels = mergeProviderCatalog({
                  previousBase,
                  previousBaseHasThinking,
                  currentLive: extracted.models,
                  nextBase,
                });
              }
            }

            const nextProvider = this.providerConfig(next, true, mergedModels, current?.command);
            visibleModels = toPublicModels(nextProvider.models);
            next.publishedCommandModelId = resolveDefaultModelId(nextProvider.models);
            if (source !== "manual" && initial.phase === "available" && matchesAppliedProvider(current, next, nextProvider)) {
              this.lastAppliedFingerprint = baseFingerprint;
              return;
            }
            await this.apply(config, next, true, mergedModels);
            this.lastAppliedFingerprint = baseFingerprint;
            enabledApplied = true;
          });
        } catch (error) {
          if (error instanceof ConfigError && error.code === "PROVIDER_CONFLICT") {
            const conflictState: State = {
              ...initial,
              phase: "unavailable",
              models: [],
              publishedModels: undefined,
              publishedCommandModelId: undefined,
              checkedAt: nowIso,
              error: error.message,
              syncRuntime: {
                ...initial.syncRuntime,
                etag: null,
                lastModified: null,
                lastProbeKind: "config_conflict",
                lastAutoProbeAt,
                backoffUntil: null,
                pausedReason: error.message,
              },
            };
            await this.persistSafely(conflictState);
            return { state: conflictState };
          }
          const message = error instanceof ConfigError ? error.message : "无法更新 Paseo 供应商配置，请重新获取模型。";
          return {
            state: await this.handleProbeFailure(initial, source, providedConfig, { kind: "transient_error", message }),
          };
        }
      }

      try {
        await this.store.write(next);
      } catch {
        // Never leave the provider enabled if persisting the newly enabled state failed.
        const failedState: State = {
          ...initial,
          phase: "unavailable",
          models: [],
          publishedModels: undefined,
          publishedCommandModelId: undefined,
          checkedAt: nowIso,
          error: "模型获取或 Paseo 配置更新失败，请重试。",
          syncRuntime: {
            ...initial.syncRuntime,
            etag: null,
            lastModified: null,
            lastProbeKind: "transient_error",
            lastAutoProbeAt,
          },
        };
        if (enabledApplied || initial.phase === "available") {
          try {
            await this.withConfig(providedConfig, (config) => this.apply(config, failedState, false));
          } catch {
            failedState.error += " Paseo 禁用操作未确认，请暂勿使用该入口。";
          }
        }
        await this.persistSafely(failedState);
        return { state: failedState };
      }

      this.maybeNotifyOnOpen(initial, next, source);
      return { state: next, visibleModels };
    }

    if (result.kind === "closed") {
      const next: State = {
        ...initial,
        phase: "unavailable",
        models: [],
        publishedModels: undefined,
        publishedCommandModelId: undefined,
        checkedAt: nowIso,
        error: result.message,
        syncRuntime: {
          etag: null,
          lastModified: null,
          lastProbeKind: "closed",
          lastAutoProbeAt,
          consecutiveFailures: 0,
          backoffUntil: null,
          pausedReason: null,
        },
      };
      if (initial.phase === "available" || source === "manual") {
        await this.disableSafely(next, providedConfig);
      }
      await this.persistSafely(next);
      return { state: next };
    }

    if (result.kind === "auth_error") {
      const next: State = {
        ...initial,
        phase: "unavailable",
        models: [],
        publishedModels: undefined,
        publishedCommandModelId: undefined,
        checkedAt: nowIso,
        error: result.message,
        syncRuntime: {
          etag: null,
          lastModified: null,
          lastProbeKind: "auth_error",
          lastAutoProbeAt,
          consecutiveFailures: initial.syncRuntime.consecutiveFailures + 1,
          backoffUntil: null,
          pausedReason: result.message,
        },
      };
      if (initial.phase === "available" || source === "manual") {
        await this.disableSafely(next, providedConfig);
      }
      await this.persistSafely(next);
      return { state: next };
    }

    return { state: await this.handleProbeFailure(initial, source, providedConfig, result) };
  }

  private async handleProbeFailure(
    initial: State,
    source: ProbeSource,
    providedConfig: ConfigApi | undefined,
    result: Extract<ProbeResult, { kind: "rate_limited" | "transient_error" }>,
  ): Promise<State> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const lastAutoProbeAt = source === "manual" ? initial.syncRuntime.lastAutoProbeAt : nowIso;
    const failures = initial.syncRuntime.consecutiveFailures + 1;
    const retryAfterMs = result.kind === "rate_limited" ? result.retryAfterMs : null;
    const backoffMs = computeBackoffMs(baseIntervalMsFor(initial), failures, retryAfterMs);
    const backoffUntil = new Date(nowMs + backoffMs).toISOString();

    const keepAvailable = source !== "manual"
      && initial.phase === "available"
      && failures < TRANSIENT_DISABLE_THRESHOLD;

    if (keepAvailable) {
      const softState: State = {
        ...initial,
        checkedAt: nowIso,
        syncRuntime: {
          ...initial.syncRuntime,
          lastProbeKind: result.kind,
          lastAutoProbeAt,
          consecutiveFailures: failures,
          backoffUntil,
          pausedReason: null,
        },
      };
      await this.persistSafely(softState);
      return softState;
    }

    const failedState: State = {
      ...initial,
      phase: "unavailable",
      models: [],
      publishedModels: undefined,
      publishedCommandModelId: undefined,
      checkedAt: nowIso,
      error: result.message,
      syncRuntime: {
        etag: null,
        lastModified: null,
        lastProbeKind: result.kind,
        lastAutoProbeAt,
        consecutiveFailures: failures,
        backoffUntil,
        pausedReason: null,
      },
    };
    if (initial.phase === "available" || source === "manual") {
      await this.disableSafely(failedState, providedConfig);
    }
    await this.persistSafely(failedState);
    return failedState;
  }

  private async disableSafely(state: State, providedConfig: ConfigApi | undefined): Promise<void> {
    try {
      await this.withConfig(providedConfig, (config) => this.apply(config, state, false));
    } catch (error) {
      if (error instanceof ConfigError && error.code === "PROVIDER_CONFLICT") {
        state.error = error.message;
        state.syncRuntime.pausedReason = error.message;
        state.syncRuntime.lastProbeKind = "config_conflict";
        return;
      }
      state.error = `${state.error ?? ""} Paseo 禁用操作未确认，请暂勿使用该入口。`.trim();
    }
  }

  private async persistSafely(state: State): Promise<void> {
    try {
      await this.store.write(state);
    } catch {
      state.error = `${state.error ?? ""} 本地状态保存失败，请检查磁盘空间或权限。`.trim();
    }
  }

  private maybeNotifyOnOpen(previous: State, next: State, source: ProbeSource): void {
    if (source === "manual") return;
    if (previous.phase !== "available" && next.autoSync.notifyOnOpen) {
      const defaultId = next.models[0]?.id;
      const body = defaultId
        ? `发现 ${next.models.length} 个可用模型（默认：${defaultId}），已自动启用。`
        : `发现 ${next.models.length} 个可用模型，已自动启用。`;
      this.sendNotification({
        title: "Codex · Direct 已开放",
        body,
        key: "codex-direct:open",
      });
      return;
    }
    if (
      previous.phase === "available"
      && next.autoSync.notifyOnCatalogChange
      && !sameModels(previous.models, next.models)
    ) {
      const prevIds = new Set(previous.models.map((model) => model.id));
      const nextIds = new Set(next.models.map((model) => model.id));
      const added = [...nextIds].filter((id) => !prevIds.has(id)).length;
      const removed = [...prevIds].filter((id) => !nextIds.has(id)).length;
      this.sendNotification({
        title: "Codex · Direct 模型目录已更新",
        body: `当前共 ${next.models.length} 个模型（新增 ${added}，下线 ${removed}）。`,
        key: "codex-direct:catalog",
      });
    }
  }
}
