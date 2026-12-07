import { describe, expect, it } from "vitest";
import { defaultAutoSyncConfig, defaultSyncRuntime, type AutoSyncConfig } from "../shared/contracts";
import {
  canRunAutoProbeNow,
  computeBackoffMs,
  computeScheduleDecision,
  isWithinActiveWindow,
  MIN_AUTO_PROBE_COOLDOWN_MS,
  nextActiveWindowStart,
  WINDOW_ENTRY_MAX_JITTER_MS,
} from "./scheduler";

function localTime(year: number, month: number, day: number, hour: number, minute = 0, second = 0): Date {
  return new Date(year, month - 1, day, hour, minute, second, 0);
}

function enabledConfig(overrides: Partial<AutoSyncConfig> = {}): AutoSyncConfig {
  return { ...defaultAutoSyncConfig(), enabled: true, ...overrides };
}

describe("active window helpers", () => {
  it("evaluates daytime windows accurately", () => {
    const window = { enabled: true, startHour: 9, endHour: 23 };
    expect(isWithinActiveWindow(localTime(2026, 12, 6, 8, 59), window)).toBe(false);
    expect(isWithinActiveWindow(localTime(2026, 12, 6, 9, 0), window)).toBe(true);
    expect(isWithinActiveWindow(localTime(2026, 12, 6, 22, 59), window)).toBe(true);
    expect(isWithinActiveWindow(localTime(2026, 12, 6, 23, 0), window)).toBe(false);
  });

  it("supports cross-midnight windows", () => {
    const window = { enabled: true, startHour: 20, endHour: 2 };
    expect(isWithinActiveWindow(localTime(2026, 12, 6, 19, 59), window)).toBe(false);
    expect(isWithinActiveWindow(localTime(2026, 12, 6, 20, 0), window)).toBe(true);
    expect(isWithinActiveWindow(localTime(2026, 12, 7, 0, 30), window)).toBe(true);
    expect(isWithinActiveWindow(localTime(2026, 12, 7, 1, 59), window)).toBe(true);
    expect(isWithinActiveWindow(localTime(2026, 12, 7, 2, 0), window)).toBe(false);
  });

  it("finds the next window start across same-day and next-day boundaries", () => {
    const window = { enabled: true, startHour: 9, endHour: 23 };
    expect(nextActiveWindowStart(localTime(2026, 12, 6, 7, 30), window)).toEqual(localTime(2026, 12, 6, 9, 0));
    expect(nextActiveWindowStart(localTime(2026, 12, 6, 9, 0), window)).toEqual(localTime(2026, 12, 7, 9, 0));
    expect(nextActiveWindowStart(localTime(2026, 12, 6, 23, 15), window)).toEqual(localTime(2026, 12, 7, 9, 0));
  });
});

describe("computeBackoffMs & cooldown", () => {
  it("applies exponential backoff with cap and respects Retry-After", () => {
    expect(computeBackoffMs(15 * 60_000, 1)).toBe(15 * 60_000);
    expect(computeBackoffMs(15 * 60_000, 2)).toBe(30 * 60_000);
    expect(computeBackoffMs(15 * 60_000, 3)).toBe(60 * 60_000);
    expect(computeBackoffMs(15 * 60_000, 5)).toBe(120 * 60_000);
    expect(computeBackoffMs(15 * 60_000, 1, 45 * 60_000)).toBe(45 * 60_000);
  });

  it("enforces the global minimum auto-probe cooldown", () => {
    const base = Date.UTC(2026, 11, 6, 12, 0, 0);
    const iso = new Date(base).toISOString();
    expect(canRunAutoProbeNow(base, null)).toBe(true);
    expect(canRunAutoProbeNow(base + MIN_AUTO_PROBE_COOLDOWN_MS - 1, iso)).toBe(false);
    expect(canRunAutoProbeNow(base + MIN_AUTO_PROBE_COOLDOWN_MS, iso)).toBe(true);
  });
});

describe("computeScheduleDecision", () => {
  const noJitter = () => 0.5;

  it("returns non-scheduling modes for disabled, unconfigured, paused, and open hook_only", () => {
    const nowMs = localTime(2026, 12, 6, 14, 0).getTime();
    const base = { nowMs, hasCredentials: true, checkedAt: null, syncRuntime: defaultSyncRuntime() };

    expect(computeScheduleDecision({ ...base, phase: "unavailable", autoSync: defaultAutoSyncConfig() }, noJitter))
      .toEqual({ mode: "disabled", nextProbeAt: null, delayMs: null });
    expect(computeScheduleDecision({ ...base, phase: "unconfigured", hasCredentials: false, autoSync: enabledConfig() }, noJitter))
      .toEqual({ mode: "unconfigured", nextProbeAt: null, delayMs: null });
    expect(computeScheduleDecision({
      ...base, phase: "unavailable", autoSync: enabledConfig(),
      syncRuntime: { ...defaultSyncRuntime(), pausedReason: "认证失败（HTTP 401）" },
    }, noJitter)).toEqual({ mode: "paused", nextProbeAt: null, delayMs: null });
    expect(computeScheduleDecision({
      ...base, phase: "available", autoSync: enabledConfig({ openStrategy: "hook_only" }),
    }, noJitter)).toEqual({ mode: "open_hook_only", nextProbeAt: null, delayMs: null });
  });

  it("switches cadence between closed interval and open slow-down interval", () => {
    const now = localTime(2026, 12, 6, 14, 0);
    const checkedAt = now.toISOString();
    const autoSync = enabledConfig({ closedIntervalMinutes: 15, openStrategy: "60m" });

    const closed = computeScheduleDecision({
      nowMs: now.getTime(), phase: "unavailable", hasCredentials: true, checkedAt, autoSync, syncRuntime: defaultSyncRuntime(),
    }, noJitter);
    expect(closed).toEqual({
      mode: "watching_closed",
      nextProbeAt: new Date(now.getTime() + 15 * 60_000).toISOString(),
      delayMs: 15 * 60_000,
    });

    const open = computeScheduleDecision({
      nowMs: now.getTime(), phase: "available", hasCredentials: true, checkedAt, autoSync, syncRuntime: defaultSyncRuntime(),
    }, noJitter);
    expect(open).toEqual({
      mode: "watching_open",
      nextProbeAt: new Date(now.getTime() + 60 * 60_000).toISOString(),
      delayMs: 60 * 60_000,
    });
  });

  it("applies ±15% jitter symmetrically around the configured interval", () => {
    const now = localTime(2026, 12, 6, 14, 0);
    const input = {
      nowMs: now.getTime(),
      phase: "unavailable" as const,
      hasCredentials: true,
      checkedAt: now.toISOString(),
      autoSync: enabledConfig({ closedIntervalMinutes: 20 }),
      syncRuntime: defaultSyncRuntime(),
    };
    expect(computeScheduleDecision(input, () => 0).delayMs).toBe(17 * 60_000);
    expect(computeScheduleDecision(input, () => 1).delayMs).toBe(23 * 60_000);
  });

  it("sleeps until the next active window start + startup jitter when outside the window", () => {
    const now = localTime(2026, 12, 6, 23, 30);
    const autoSync = enabledConfig({
      closedIntervalMinutes: 15,
      activeWindow: { enabled: true, startHour: 9, endHour: 23 },
    });
    const decision = computeScheduleDecision({
      nowMs: now.getTime(),
      phase: "unavailable",
      hasCredentials: true,
      checkedAt: now.toISOString(),
      autoSync,
      syncRuntime: defaultSyncRuntime(),
    }, () => 0.5);

    const expectedStart = localTime(2026, 12, 7, 9, 0).getTime() + WINDOW_ENTRY_MAX_JITTER_MS / 2;
    expect(decision.mode).toBe("outside_window");
    expect(decision.nextProbeAt).toBe(new Date(expectedStart).toISOString());
    expect(decision.delayMs).toBe(expectedStart - now.getTime());
  });

  it("snaps a backoff that spills past window end to the next window start", () => {
    const now = localTime(2026, 12, 6, 22, 50);
    const autoSync = enabledConfig({
      closedIntervalMinutes: 15,
      activeWindow: { enabled: true, startHour: 9, endHour: 23 },
    });
    const backoffUntil = new Date(now.getTime() + 30 * 60_000).toISOString();
    const decision = computeScheduleDecision({
      nowMs: now.getTime(),
      phase: "unavailable",
      hasCredentials: true,
      checkedAt: now.toISOString(),
      autoSync,
      syncRuntime: { ...defaultSyncRuntime(), backoffUntil },
    }, () => 0);

    expect(decision.mode).toBe("backing_off");
    expect(decision.nextProbeAt).toBe(localTime(2026, 12, 7, 9, 0).toISOString());
  });

  it("handles cross-midnight windows when sleeping during daytime", () => {
    const now = localTime(2026, 12, 6, 14, 0);
    const autoSync = enabledConfig({
      closedIntervalMinutes: 15,
      activeWindow: { enabled: true, startHour: 20, endHour: 2 },
    });
    const decision = computeScheduleDecision({
      nowMs: now.getTime(),
      phase: "unavailable",
      hasCredentials: true,
      checkedAt: null,
      autoSync,
      syncRuntime: defaultSyncRuntime(),
    }, () => 0);

    expect(decision.mode).toBe("outside_window");
    expect(decision.nextProbeAt).toBe(localTime(2026, 12, 6, 20, 0).toISOString());
  });
});
