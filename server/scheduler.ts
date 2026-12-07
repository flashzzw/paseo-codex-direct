import type { ActiveWindowConfig, AutoSyncConfig, OpenStrategy, SchedulerMode, SyncRuntime } from "../shared/contracts";
import type { State } from "./store";

export const MIN_AUTO_PROBE_COOLDOWN_MS = 5 * 60_000;
export const MAX_BACKOFF_MS = 120 * 60_000;
export const WINDOW_ENTRY_MAX_JITTER_MS = 2 * 60_000;
export const JITTER_RATIO = 0.15;

export const OPEN_STRATEGY_MS: Record<Exclude<OpenStrategy, "hook_only">, number> = {
  "30m": 30 * 60_000,
  "60m": 60 * 60_000,
  "120m": 120 * 60_000,
};

export interface ScheduleInput {
  nowMs: number;
  phase: State["phase"];
  hasCredentials: boolean;
  checkedAt: string | null;
  autoSync: AutoSyncConfig;
  syncRuntime: Pick<SyncRuntime, "lastAutoProbeAt" | "backoffUntil" | "pausedReason">;
}

export interface ScheduleDecision {
  mode: SchedulerMode;
  nextProbeAt: string | null;
  delayMs: number | null;
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(1, Math.max(0, value));
}

function parseTimestamp(iso: string | null): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : parsed;
}

export function detectHostTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function isWithinActiveWindow(date: Date, window: ActiveWindowConfig): boolean {
  if (!window.enabled || window.startHour === window.endHour) return true;
  const hour = date.getHours();
  if (window.startHour < window.endHour) {
    return hour >= window.startHour && hour < window.endHour;
  }
  return hour >= window.startHour || hour < window.endHour;
}

export function nextActiveWindowStart(after: Date, window: ActiveWindowConfig): Date {
  const candidate = new Date(after.getTime());
  candidate.setHours(window.startHour, 0, 0, 0);
  if (candidate.getTime() <= after.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
    candidate.setHours(window.startHour, 0, 0, 0);
  }
  return candidate;
}

export function computeBackoffMs(
  baseIntervalMs: number,
  consecutiveFailures: number,
  retryAfterMs?: number | null,
): number {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const exponential = Math.min(MAX_BACKOFF_MS, baseIntervalMs * (2 ** exponent));
  return Math.max(MIN_AUTO_PROBE_COOLDOWN_MS, exponential, retryAfterMs ?? 0);
}

export function canRunAutoProbeNow(
  nowMs: number,
  lastAutoProbeAt: string | null,
  cooldownMs = MIN_AUTO_PROBE_COOLDOWN_MS,
): boolean {
  const last = parseTimestamp(lastAutoProbeAt);
  if (last === null) return true;
  return nowMs - last >= cooldownMs;
}

export function computeScheduleDecision(
  input: ScheduleInput,
  random: () => number = Math.random,
): ScheduleDecision {
  const { nowMs, phase, hasCredentials, checkedAt, autoSync, syncRuntime } = input;
  if (!autoSync.enabled) {
    return { mode: "disabled", nextProbeAt: null, delayMs: null };
  }
  if (!hasCredentials || phase === "unconfigured") {
    return { mode: "unconfigured", nextProbeAt: null, delayMs: null };
  }
  if (syncRuntime.pausedReason) {
    return { mode: "paused", nextProbeAt: null, delayMs: null };
  }
  if (phase === "available" && autoSync.openStrategy === "hook_only") {
    return { mode: "open_hook_only", nextProbeAt: null, delayMs: null };
  }

  const baseIntervalMs = phase === "available"
    ? OPEN_STRATEGY_MS[autoSync.openStrategy as Exclude<OpenStrategy, "hook_only">]
    : autoSync.closedIntervalMinutes * 60_000;

  const checkedMs = parseTimestamp(checkedAt);
  const autoMs = parseTimestamp(syncRuntime.lastAutoProbeAt);
  let anchorMs: number | null = null;
  if (checkedMs !== null && autoMs !== null) anchorMs = Math.max(checkedMs, autoMs);
  else anchorMs = checkedMs ?? autoMs;
  if (anchorMs !== null && anchorMs > nowMs) anchorMs = nowMs;

  const jitterFactor = 1 + (clampUnit(random()) * 2 - 1) * JITTER_RATIO;
  const jitteredInterval = Math.max(MIN_AUTO_PROBE_COOLDOWN_MS, Math.round(baseIntervalMs * jitterFactor));

  let candidateMs = anchorMs === null ? nowMs : Math.max(nowMs, anchorMs + jitteredInterval);
  const backoffMs = parseTimestamp(syncRuntime.backoffUntil);
  const isBackingOff = backoffMs !== null && backoffMs > nowMs;
  if (backoffMs !== null && backoffMs > candidateMs) {
    candidateMs = backoffMs;
  }

  const nowDate = new Date(nowMs);
  const nowInWindow = isWithinActiveWindow(nowDate, autoSync.activeWindow);
  let snappedToWindow = false;
  if (autoSync.activeWindow.enabled && !isWithinActiveWindow(new Date(candidateMs), autoSync.activeWindow)) {
    const start = nextActiveWindowStart(new Date(candidateMs), autoSync.activeWindow).getTime();
    candidateMs = start + Math.round(clampUnit(random()) * WINDOW_ENTRY_MAX_JITTER_MS);
    snappedToWindow = true;
  }

  let mode: SchedulerMode;
  if (!nowInWindow) {
    mode = isBackingOff && !snappedToWindow ? "backing_off" : "outside_window";
  } else if (isBackingOff) {
    mode = "backing_off";
  } else if (phase === "available") {
    mode = "watching_open";
  } else {
    mode = "watching_closed";
  }

  return {
    mode,
    nextProbeAt: new Date(candidateMs).toISOString(),
    delayMs: Math.max(0, candidateMs - nowMs),
  };
}
