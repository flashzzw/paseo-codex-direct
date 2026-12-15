import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginNotificationSendInput } from "@getpaseo/plugin/server";
import {
  defaultAutoSyncConfig,
  OperationError,
  PROVIDER_DESCRIPTION,
  PROVIDER_ID,
  type ErrorCode,
  type Model,
  type Status,
} from "../shared/contracts";
import type { ProbeResult } from "./catalog";
import { DirectService, type DirectServiceOptions } from "./service";
import { emptyState, type State, type Store } from "./store";
import { readCodexThinkingOptions } from "./thinking-options";

const privateStatePath = "/private-test-directory/codex-direct/state.json";

async function expectOperationError(operation: Promise<unknown>, code: ErrorCode, userMessage: string) {
  await expect(operation).rejects.toBeInstanceOf(OperationError);
  await expect(operation).rejects.toMatchObject({ code, userMessage, message: `[codex-direct:${code}] ${userMessage}` });
}

function deferred<Result>() {
  let resolve!: (value: Result) => void;
  const promise = new Promise<Result>((done) => { resolve = done; });
  return { promise, resolve };
}

function openResult(models: Model[] = [{ id: "test-model", label: "test-model" }], headers: { etag?: string | null; lastModified?: string | null } = {}): ProbeResult {
  return { kind: "open", models, etag: headers.etag ?? null, lastModified: headers.lastModified ?? null };
}

function fixture(options: {
  probe?: DirectServiceOptions["probe"];
  readThinkingOptions?: DirectServiceOptions["readThinkingOptions"];
  profile?: DirectServiceOptions["profile"];
  resolveModels?: DirectServiceOptions["resolveModels"];
  nowMs?: number;
} = {}) {
  let currentNowMs = options.nowMs ?? new Date(2026, 11, 6, 14, 0, 0).getTime();
  let state = emptyState();
  const store: Store = {
    read: async () => structuredClone(state),
    write: vi.fn(async (next) => { state = structuredClone(next); }),
  };
  const providers: Record<string, Record<string, unknown>> = {
    codex: { label: "Existing", models: [{ id: "existing-model" }] },
  };
  const patch = vi.fn(async (input: { providers: Record<string, Record<string, unknown>> }) => {
    for (const [id, changes] of Object.entries(input.providers)) providers[id] = { ...providers[id], ...changes };
    return { config: { providers: structuredClone(providers) } };
  });
  const config = {
    get: async () => ({ config: { providers: structuredClone(providers) } }),
    patch,
  } as unknown as PaseoApi["config"];
  const backgroundCalls = vi.fn<() => void>();
  const withBackgroundConfig: NonNullable<DirectServiceOptions["withBackgroundConfig"]> = async (work) => {
    backgroundCalls();
    return work(config);
  };
  const notify = vi.fn(async (_input: PluginNotificationSendInput) => ({ status: "sent" as const, notificationId: "n1" }));
  const probe = vi.fn(options.probe ?? (async (): Promise<ProbeResult> => openResult()));

  const service = new DirectService(store, {
    probe,
    profile: options.profile,
    resolveModels: options.resolveModels,
    readThinkingOptions: options.readThinkingOptions ?? (async () => new Map()),
    withBackgroundConfig,
    notify,
    now: () => currentNowMs,
    random: () => 0.5,
    hostTimeZone: "Asia/Shanghai",
  });

  const save = () => service.save({ revision: "initial", baseUrl: "https://supplier.example/v1/", apiKey: "private-test-key" }, config);
  const advanceTime = (ms: number) => { currentNowMs += ms; };
  const setNow = (ms: number) => { currentNowMs = ms; };

  return {
    service,
    config,
    store,
    probe,
    providers,
    patch,
    withBackgroundConfig: backgroundCalls,
    notify,
    save,
    advanceTime,
    setNow,
    state: () => state,
  };
}

it("publishes Model Sync edits from the saved upstream catalog and retains them after reconnect", async () => {
  const upstream = [{ id: "listed", label: "Listed" }];
  const manual = { id: "unlisted", label: "Unlisted", isDefault: true };
  const outcomes: ProbeResult[] = [openResult(upstream), { kind: "auth_error", statusCode: 401, message: "closed" }, openResult(upstream)];
  let transform = (models: readonly { id: string; label: string }[]) => [...models];
  const writeProfile = vi.fn(async () => undefined);
  const setup = fixture({
    probe: async () => outcomes.shift() ?? openResult(upstream),
    profile: { write: writeProfile },
    resolveModels: async (models) => transform(models),
  });
  const saved = await setup.save();
  await setup.service.fetch(saved.revision, setup.config);
  transform = () => [manual];
  expect(await setup.service.applyModelSyncCatalog(setup.config)).toBe(true);
  expect(writeProfile).toHaveBeenLastCalledWith("https://supplier.example/v1", [manual], undefined);
  expect((await setup.service.status(setup.config)).models.map(({ id }) => id)).toEqual(["unlisted"]);
  const down = await setup.service.fetch(saved.revision, setup.config);
  expect(down.phase).toBe("unavailable");
  const up = await setup.service.fetch(down.revision, setup.config);
  expect(up.models.map(({ id }) => id)).toEqual(["unlisted"]);
  transform = (models) => [...models];
  expect(await setup.service.applyModelSyncCatalog(setup.config)).toBe(true);
  expect((await setup.service.status(setup.config)).models.map(({ id }) => id)).toEqual(["listed"]);
});

it("publishes capabilities and review selection to Codex while preserving a native executable", async () => {
  const metadata = { contextLimit: 200000, modalitiesInput: ["text"] };
  const models = [
    { id: "primary", label: "Primary", isDefault: true, metadata },
    { id: "reviewer", label: "Reviewer" },
  ];
  let reviewModelId: string | undefined = "reviewer";
  const write = vi.fn(async () => undefined);
  const setup = fixture({
    resolveModels: async () => ({ models, reviewModelId }),
    profile: { write },
  });
  const saved = await setup.save();
  const executable = "C:\\Program Files\\Codex\\codex.exe";
  (setup.providers[PROVIDER_ID]!.command as string[])[0] = executable;
  await setup.service.fetch(saved.revision, setup.config);
  expect(write).toHaveBeenLastCalledWith("https://supplier.example/v1", models, "reviewer");
  expect(setup.providers[PROVIDER_ID]?.command).toEqual([
    executable, "-c", 'model_provider="OpenAI"', "-c", 'model="primary"', "-c", 'review_model="reviewer"',
  ]);
  expect((setup.providers[PROVIDER_ID]?.models as Record<string, unknown>[])[0]).not.toHaveProperty("metadata");
  await expect(setup.service.assertAvailable(setup.config, "primary")).resolves.toBeUndefined();
  reviewModelId = undefined;
  await setup.service.applyModelSyncCatalog(setup.config);
  expect(setup.providers[PROVIDER_ID]?.command).toContain('review_model="primary"');
  await expect(setup.service.assertAvailable(setup.config, "primary")).resolves.toBeUndefined();
});

describe("direct endpoint lifecycle", () => {
  it("does not contact the supplier until explicitly requested and never returns the secret", async () => {
    const setup = fixture();
    expect((await setup.service.status(setup.config)).phase).toBe("unconfigured");
    const saved = await setup.save();
    expect(saved).toMatchObject({ baseUrl: "https://supplier.example/v1", phase: "unverified", hasApiKey: true, models: [] });
    expect(JSON.stringify(saved)).not.toContain("private-test-key");
    expect(setup.probe).not.toHaveBeenCalled();
    expect(setup.providers[PROVIDER_ID]).toMatchObject({ enabled: false, models: [], additionalModels: [] });
    expect(setup.providers.codex).toEqual({ label: "Existing", models: [{ id: "existing-model" }] });
  });

  it("enables a native Codex provider only after successful discovery", async () => {
    const setup = fixture();
    const saved = await setup.save();
    const result = await setup.service.fetch(saved.revision, setup.config);
    expect(result.phase).toBe("available");
    expect(setup.probe).toHaveBeenCalledExactlyOnceWith("https://supplier.example/v1", "private-test-key", expect.anything());
    expect(setup.providers[PROVIDER_ID]).toMatchObject({
      extends: "codex", enabled: true, description: PROVIDER_DESCRIPTION,
      env: { CODEX_DIRECT_API_KEY: "private-test-key" },
      command: ["codex", "-c", 'model_provider="OpenAI"', "-c", 'model="test-model"', "-c", 'review_model="test-model"'],
      models: [{ id: "test-model", label: "test-model", isDefault: true }], additionalModels: [],
    });
    await expect(setup.service.assertAvailable(setup.config, "test-model")).resolves.toBeUndefined();
    await expect(setup.service.assertAvailable(setup.config, "other-model")).rejects.toThrow("不在当前供应商列表");
  });

  it("publishes thinking options for exact catalog matches without adding other models", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codex-direct-thinking-"));
    const cache = join(directory, "models_cache.json");
    const setup = fixture({
      probe: async () => openResult([
        { id: "test-model", label: "test-model" },
        { id: "vendor/test-model", label: "vendor/test-model" },
      ]),
      readThinkingOptions: () => readCodexThinkingOptions(cache),
    });
    try {
      await writeFile(cache, JSON.stringify({ models: [
        {
          slug: "test-model", default_reasoning_level: "high",
          supported_reasoning_levels: [{ effort: "low" }, null, { effort: "high" }, { effort: "low" }, { effort: "xhigh" }],
        },
        { slug: "not-offered", supported_reasoning_levels: [{ effort: "medium" }] },
        { slug: "invalid-entry", supported_reasoning_levels: null },
      ] }));
      const saved = await setup.save();
      const result = await setup.service.fetch(saved.revision, setup.config);

      expect(result.phase).toBe("available");
      expect(setup.providers[PROVIDER_ID]?.models).toEqual([
        {
          id: "test-model", label: "test-model", isDefault: true,
          thinkingOptions: [
            { id: "low", label: "Low" }, { id: "high", label: "High", isDefault: true }, { id: "xhigh", label: "Extra High" },
          ],
        },
        { id: "vendor/test-model", label: "vendor/test-model", isDefault: false },
      ]);

      await rm(cache);
      const refreshed = await setup.service.fetch(saved.revision, setup.config);
      expect(refreshed.phase).toBe("available");
      expect(setup.providers[PROVIDER_ID]?.models).toEqual([
        { id: "test-model", label: "test-model", isDefault: true },
        { id: "vendor/test-model", label: "vendor/test-model", isDefault: false },
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("clears an old catalog and disables the provider after a failed manual refresh", async () => {
    const setup = fixture();
    const saved = await setup.save();
    await setup.service.fetch(saved.revision, setup.config);
    setup.probe.mockResolvedValueOnce({ kind: "auth_error", statusCode: 401, message: "认证失败（HTTP 401）" });
    const result = await setup.service.fetch(saved.revision, setup.config);
    expect(result).toMatchObject({ phase: "unavailable", error: "认证失败（HTTP 401）", models: [] });
    expect(result.sync.pausedReason).toBe("认证失败（HTTP 401）");
    expect(setup.providers[PROVIDER_ID]).toMatchObject({ enabled: false, models: [], additionalModels: [] });
    await expect(setup.service.assertAvailable(setup.config)).rejects.toThrow("当前不可用");
  });

  it("keeps the active provider available during an in-flight non-destructive probe", async () => {
    const started = deferred<void>();
    const release = deferred<ProbeResult>();
    const setup = fixture();
    const saved = await setup.save();
    await setup.service.fetch(saved.revision, setup.config);

    setup.probe.mockImplementationOnce(async () => {
      started.resolve();
      return release.promise;
    });
    const fetching = setup.service.fetch(saved.revision, setup.config);
    await started.promise;
    try {
      const midStatus = await setup.service.status(setup.config);
      expect(midStatus).toMatchObject({
        phase: "available",
        models: [{ id: "test-model", label: "test-model" }],
        sync: { syncing: true },
      });
      await expect(setup.service.assertAvailable(setup.config, "test-model")).resolves.toBeUndefined();
      expect(setup.providers[PROVIDER_ID]?.enabled).toBe(true);
    } finally {
      release.resolve(openResult());
      await fetching;
    }
  });

  it("returns the configuration diagnostic when enabling the provider does not take effect", async () => {
    const setup = fixture();
    const saved = await setup.save();
    const patch = setup.patch.getMockImplementation()!;
    setup.patch.mockImplementation((input) => {
      const provider = input.providers[PROVIDER_ID];
      if (!provider?.enabled) return patch(input);
      return patch({ providers: { [PROVIDER_ID]: { ...provider, enabled: false } } });
    });

    const result = await setup.service.fetch(saved.revision, setup.config);

    expect(result).toMatchObject({
      phase: "unavailable", error: "Paseo 配置未按预期生效，请检查是否有其他插件在修改该供应商。", models: [],
    });
    expect(setup.providers[PROVIDER_ID]).toMatchObject({ enabled: false, models: [] });
  });

  it("returns the configuration diagnostic when patching the enabled provider fails", async () => {
    const setup = fixture();
    const saved = await setup.save();
    const patch = setup.patch.getMockImplementation()!;
    setup.patch.mockImplementation(async (input) => {
      if (input.providers[PROVIDER_ID]?.enabled) throw new Error("sensitive config patch details");
      return patch(input);
    });

    const result = await setup.service.fetch(saved.revision, setup.config);

    expect(result).toMatchObject({
      phase: "unavailable", error: "无法更新 Paseo 供应商配置，请重新获取模型。", models: [],
    });
    expect(setup.providers[PROVIDER_ID]).toMatchObject({ enabled: false, models: [] });
  });

  it("invalidates verification and resets sync runtime while preserving autoSync when credentials change", async () => {
    const setup = fixture();
    const saved = await setup.save();
    await setup.service.updateAutoSync({ ...defaultAutoSyncConfig(), enabled: true, closedIntervalMinutes: 20 }, setup.config);
    setup.probe.mockResolvedValueOnce({ kind: "auth_error", statusCode: 401, message: "认证失败（HTTP 401）" });
    await setup.service.fetch(saved.revision, setup.config);
    expect(setup.state().syncRuntime.pausedReason).toContain("HTTP 401");

    const updated = await setup.service.save({ revision: saved.revision, baseUrl: saved.baseUrl, apiKey: "replacement-key" }, setup.config);
    expect(updated).toMatchObject({
      phase: "unverified",
      models: [],
      checkedAt: null,
      autoSync: { enabled: true, closedIntervalMinutes: 20 },
      sync: { pausedReason: null, consecutiveFailures: 0 },
    });
    expect(setup.providers[PROVIDER_ID]?.enabled).toBe(false);
    await expectOperationError(setup.service.fetch(saved.revision, setup.config),
      "REVISION_CONFLICT", "配置已更新，请刷新后重新获取模型。");
  });

  it("does not reuse a saved credential at a newly entered endpoint", async () => {
    const setup = fixture();
    const saved = await setup.save();
    await expectOperationError(setup.service.save({ revision: saved.revision, baseUrl: "https://another.example" }, setup.config),
      "API_KEY_REQUIRED_FOR_NEW_URL", "更换 BASE_URL 时请重新填写 API Key，避免将原密钥发送到其他地址。");
    expect(setup.state().baseUrl).toBe(saved.baseUrl);
    expect(setup.probe).not.toHaveBeenCalled();
  });

  it("preserves the key and verified catalog when saving an equivalent connection", async () => {
    const setup = fixture();
    const saved = await setup.save();
    const available = await setup.service.fetch(saved.revision, setup.config);
    const patchCount = setup.patch.mock.calls.length;
    const result = await setup.service.save({ revision: saved.revision, baseUrl: "https://SUPPLIER.example/" }, setup.config);
    expect(result).toEqual(available);
    expect(setup.patch).toHaveBeenCalledTimes(patchCount);
  });

  it("preserves a verified catalog when the stored base URL has a legacy trailing slash", async () => {
    const setup = fixture();
    const saved = await setup.save();
    const available = await setup.service.fetch(saved.revision, setup.config);
    const baseUrl = "https://supplier.example/v1/";
    await setup.store.write({ ...setup.state(), baseUrl });
    setup.providers[PROVIDER_ID]!.env = { CODEX_DIRECT_API_KEY: setup.state().apiKey };
    setup.patch.mockClear();
    vi.mocked(setup.store.write).mockClear();

    const result = await setup.service.save({ revision: saved.revision, baseUrl: "https://SUPPLIER.example" }, setup.config);

    expect(result).toEqual({ ...available, baseUrl });
    expect(setup.patch).not.toHaveBeenCalled();
    expect(setup.store.write).not.toHaveBeenCalled();
    expect(setup.probe).toHaveBeenCalledTimes(1);
  });

  it("serializes simultaneous edits and rejects an outdated revision", async () => {
    const setup = fixture();
    await Promise.all([
      expect(setup.save()).resolves.toMatchObject({ phase: "unverified" }),
      expectOperationError(setup.save(), "REVISION_CONFLICT", "配置已在其他窗口更新，请刷新后重试。"),
    ]);
    expect(setup.patch).toHaveBeenCalledTimes(1);
  });

  it("refuses to overwrite an unrelated provider using the same id", async () => {
    const setup = fixture();
    setup.providers[PROVIDER_ID] = { label: "User configuration", env: { OPENAI_API_KEY: "unrelated" } };
    await expectOperationError(setup.save(), "PROVIDER_CONFLICT", "codex-direct 已被其他配置占用，插件不会覆盖它。");
    expect(setup.patch).not.toHaveBeenCalled();
    expect(setup.providers[PROVIDER_ID]?.label).toBe("User configuration");
  });

  it("rejects an emptied, malformed, or command-tampered provider config", async () => {
    const setup = fixture();
    const saved = await setup.save();
    await setup.service.fetch(saved.revision, setup.config);

    setup.providers[PROVIDER_ID]!.models = [];
    expect(await setup.service.status(setup.config)).toMatchObject({ phase: "unavailable", models: [] });
    await expect(setup.service.assertAvailable(setup.config)).rejects.toThrow("当前不可用");

    await setup.service.fetch(saved.revision, setup.config);
    setup.providers[PROVIDER_ID]!.models = [{ id: "invalid model id" }];
    expect(await setup.service.status(setup.config)).toMatchObject({
      phase: "unavailable", error: "供应商配置已被修改，请重新获取模型。", models: [],
    });

    await setup.service.fetch(saved.revision, setup.config);
    setup.providers[PROVIDER_ID]!.command = ["codex", "-c", 'model="another-model"'];
    expect(await setup.service.status(setup.config)).toMatchObject({
      phase: "unavailable", error: "供应商配置已被修改，请重新获取模型。", models: [],
    });
  });

  it("accepts models added or edited via Model Sync and preserves them across manual and background syncs", async () => {
    const customThinking = [
      { id: "high", label: "High", isDefault: true },
      { id: "xhigh", label: "Extra High" },
    ];
    const setup = fixture({
      probe: async () => openResult([
        { id: "remote-a", label: "remote-a" },
        { id: "remote-b", label: "remote-b" },
      ]),
    });
    const saved = await setup.save();
    await setup.service.updateAutoSync({ ...defaultAutoSyncConfig(), enabled: true, openStrategy: "60m" }, setup.config);
    await setup.service.fetch(saved.revision, setup.config);

    // Simulate Model Sync editing remote-a, removing remote-b, and adding custom-gpt as default.
    setup.providers[PROVIDER_ID]!.models = [
      {
        id: "remote-a",
        label: "Remote A · Direct",
        description: "via model-sync",
        isDefault: false,
        thinkingOptions: customThinking,
      },
      {
        id: "custom-gpt",
        label: "Custom GPT",
        description: "manual",
        isDefault: true,
        thinkingOptions: customThinking,
      },
    ];

    const status = await setup.service.status(setup.config);
    expect(status.phase).toBe("available");
    expect(status.models).toEqual([
      { id: "remote-a", label: "Remote A · Direct" },
      { id: "custom-gpt", label: "Custom GPT" },
    ]);
    await expect(setup.service.assertAvailable(setup.config, "custom-gpt")).resolves.toBeUndefined();
    await expect(setup.service.assertAvailable(setup.config, "remote-a")).resolves.toBeUndefined();
    await expect(setup.service.assertAvailable(setup.config, "remote-b")).rejects.toThrow("不在当前供应商列表");

    // Manual refresh when remote adds remote-c keeps custom-gpt, custom metadata, and exclusion of remote-b,
    // while aligning command to the custom default model.
    setup.probe.mockResolvedValueOnce(openResult([
      { id: "remote-a", label: "remote-a" },
      { id: "remote-b", label: "remote-b" },
      { id: "remote-c", label: "remote-c" },
    ]));
    const refreshed = await setup.service.fetch(saved.revision, setup.config);
    expect(refreshed.phase).toBe("available");
    expect(refreshed.models).toEqual([
      { id: "remote-a", label: "Remote A · Direct" },
      { id: "custom-gpt", label: "Custom GPT" },
      { id: "remote-c", label: "remote-c" },
    ]);
    expect(setup.providers[PROVIDER_ID]?.command).toEqual(["codex", "-c", 'model_provider="OpenAI"', "-c", 'model="custom-gpt"', "-c", 'review_model="custom-gpt"']);
    expect(setup.providers[PROVIDER_ID]?.models).toEqual([
      {
        id: "remote-a",
        label: "Remote A · Direct",
        description: "via model-sync",
        isDefault: false,
        thinkingOptions: customThinking,
      },
      {
        id: "custom-gpt",
        label: "Custom GPT",
        description: "manual",
        isDefault: true,
        thinkingOptions: customThinking,
      },
      { id: "remote-c", label: "remote-c", isDefault: false },
    ]);

    // Switching default model again in Model Sync (even deleting the previous custom default) stays valid.
    setup.providers[PROVIDER_ID]!.models = [
      { id: "custom-gpt-2", label: "Custom GPT 2", isDefault: true },
      { id: "remote-a", label: "Remote A · Direct", isDefault: false, thinkingOptions: customThinking },
    ];
    await expect(setup.service.assertAvailable(setup.config, "custom-gpt-2")).resolves.toBeUndefined();

    // Background scheduled probe with unchanged remote catalog skips unnecessary config.patch and keeps custom models.
    setup.advanceTime(60 * 60_000);
    setup.patch.mockClear();
    setup.probe.mockResolvedValueOnce(openResult([
      { id: "remote-a", label: "remote-a" },
      { id: "remote-b", label: "remote-b" },
      { id: "remote-c", label: "remote-c" },
    ]));
    await setup.service.runScheduledProbe();
    expect(setup.patch).not.toHaveBeenCalled();
    expect(setup.providers[PROVIDER_ID]?.models).toEqual([
      { id: "custom-gpt-2", label: "Custom GPT 2", isDefault: true },
      { id: "remote-a", label: "Remote A · Direct", isDefault: false, thinkingOptions: customThinking },
    ]);

    // Changing credentials still clears custom models so they never leak to another endpoint.
    await setup.service.save({ revision: saved.revision, baseUrl: "https://another.example/v1", apiKey: "new-key" }, setup.config);
    expect(setup.providers[PROVIDER_ID]).toMatchObject({ enabled: false, models: [], additionalModels: [] });
  });

  it("allows custom models during an in-flight probe and when overlaid via additionalModels", async () => {
    const started = deferred<void>();
    const release = deferred<ProbeResult>();
    const setup = fixture();
    const saved = await setup.save();
    await setup.service.fetch(saved.revision, setup.config);

    setup.providers[PROVIDER_ID]!.additionalModels = [{ id: "overlay-model", label: "Overlay Model" }];
    await expect(setup.service.assertAvailable(setup.config, "overlay-model")).resolves.toBeUndefined();

    setup.probe.mockImplementationOnce(async () => {
      started.resolve();
      return release.promise;
    });
    const fetching = setup.service.fetch(saved.revision, setup.config);
    await started.promise;
    try {
      await expect(setup.service.assertAvailable(setup.config, "overlay-model")).resolves.toBeUndefined();
    } finally {
      release.resolve(openResult());
      await fetching;
    }

    expect(setup.providers[PROVIDER_ID]?.additionalModels).toEqual([]);
    expect(setup.providers[PROVIDER_ID]?.models).toEqual([
      { id: "test-model", label: "test-model", isDefault: true },
      { id: "overlay-model", label: "Overlay Model", isDefault: false },
    ]);
  });

  it("does not leave the provider enabled if persisting success fails", async () => {
    const setup = fixture();
    const saved = await setup.save();
    const originalWrite = setup.store.write;
    setup.store.write = async (state: State) => {
      if (state.phase === "available") throw new Error("disk error with sensitive content");
      await originalWrite(state);
    };
    const result = await setup.service.fetch(saved.revision, setup.config);
    expect(result).toMatchObject({ phase: "unavailable", error: "模型获取或 Paseo 配置更新失败，请重试。" });
    expect(setup.providers[PROVIDER_ID]?.enabled).toBe(false);
  });

  it("reports a legacy interrupted checking state without automatically retrying", async () => {
    const setup = fixture();
    await setup.save();
    await setup.store.write({ ...setup.state(), phase: "checking" });
    const status = await setup.service.status(setup.config);
    expect(status).toMatchObject({ phase: "unavailable", models: [] });
    expect(status.error).toContain("已中断");
    expect(setup.probe).not.toHaveBeenCalled();
  });
});

describe("auto-sync scheduler, hysteresis, notifications, and hooks", () => {
  it("opens automatically on background sync, notifies once, and avoids config.patch when unchanged or 304", async () => {
    const setup = fixture();
    const saved = await setup.save();
    await setup.service.updateAutoSync({
      ...defaultAutoSyncConfig(),
      enabled: true,
      closedIntervalMinutes: 15,
      openStrategy: "60m",
      notifyOnOpen: true,
      notifyOnCatalogChange: true,
    }, setup.config);
    expect(setup.state().revision).toBe(saved.revision);

    // 1) Site initially closed -> stays unavailable without touching daemon config.
    setup.probe.mockResolvedValueOnce({ kind: "closed", message: "供应商当前未开放有效模型列表（返回空列表）。" });
    setup.withBackgroundConfig.mockClear();
    await setup.service.runScheduledProbe();
    expect(setup.state().phase).toBe("unavailable");
    expect(setup.state().syncRuntime.consecutiveFailures).toBe(0);
    expect(setup.withBackgroundConfig).not.toHaveBeenCalled();
    expect(setup.notify).not.toHaveBeenCalled();

    // 2) Cooldown blocks an immediate duplicate auto probe.
    await setup.service.runScheduledProbe();
    expect(setup.probe).toHaveBeenCalledTimes(1);

    // 3) Advance past cooldown; site opens -> patches config via background connection & notifies!
    setup.advanceTime(15 * 60_000);
    setup.probe.mockResolvedValueOnce(openResult([{ id: "gpt-5", label: "gpt-5" }], { etag: '"v1"' }));
    await setup.service.runScheduledProbe();
    expect(setup.state().phase).toBe("available");
    expect(setup.providers[PROVIDER_ID]?.enabled).toBe(true);
    expect(setup.withBackgroundConfig).toHaveBeenCalledTimes(1);
    expect(setup.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Codex · Direct 已开放", key: "codex-direct:open" }));

    // 4) Next open-cadence check sends If-None-Match and receives 304 -> zero daemon connection, zero patch!
    setup.advanceTime(60 * 60_000);
    setup.withBackgroundConfig.mockClear();
    setup.patch.mockClear();
    setup.probe.mockResolvedValueOnce({ kind: "not_modified", etag: '"v1"', lastModified: null });
    await setup.service.runScheduledProbe();
    expect(setup.probe).toHaveBeenLastCalledWith("https://supplier.example/v1", "private-test-key", expect.objectContaining({ etag: '"v1"' }));
    expect(setup.withBackgroundConfig).not.toHaveBeenCalled();
    expect(setup.patch).not.toHaveBeenCalled();

    // 5) Same 200 catalog -> also skips daemon connection & patch!
    setup.advanceTime(60 * 60_000);
    setup.probe.mockResolvedValueOnce(openResult([{ id: "gpt-5", label: "gpt-5" }], { etag: '"v2"' }));
    await setup.service.runScheduledProbe();
    expect(setup.withBackgroundConfig).not.toHaveBeenCalled();
    expect(setup.patch).not.toHaveBeenCalled();

    // 6) Catalog adds a new model -> patches config & sends catalog-change notification!
    setup.advanceTime(60 * 60_000);
    setup.notify.mockClear();
    setup.probe.mockResolvedValueOnce(openResult([{ id: "gpt-5", label: "gpt-5" }, { id: "gpt-5.1", label: "gpt-5.1" }]));
    await setup.service.runScheduledProbe();
    expect(setup.withBackgroundConfig).toHaveBeenCalledTimes(1);
    expect(setup.patch).toHaveBeenCalledTimes(1);
    expect(setup.notify).toHaveBeenCalledWith(expect.objectContaining({ title: "Codex · Direct 模型目录已更新", key: "codex-direct:catalog" }));
  });

  it("tolerates one transient background failure while available, then disables on the second consecutive failure", async () => {
    const setup = fixture();
    const saved = await setup.save();
    await setup.service.updateAutoSync({ ...defaultAutoSyncConfig(), enabled: true, openStrategy: "30m" }, setup.config);
    await setup.service.fetch(saved.revision, setup.config);
    setup.patch.mockClear();

    // 1st transient timeout -> stays available, enters backoff, no config.patch!
    setup.advanceTime(30 * 60_000);
    setup.probe.mockResolvedValueOnce({ kind: "transient_error", message: "获取模型超时，请稍后重试。" });
    await setup.service.runScheduledProbe();
    expect(setup.state().phase).toBe("available");
    expect(setup.state().syncRuntime.consecutiveFailures).toBe(1);
    expect(setup.state().syncRuntime.backoffUntil).not.toBeNull();
    expect(setup.patch).not.toHaveBeenCalled();

    // During backoff, scheduled probe is skipped.
    setup.advanceTime(10 * 60_000);
    await setup.service.runScheduledProbe();
    expect(setup.probe).toHaveBeenCalledTimes(2);

    // After backoff expires, 2nd consecutive failure disables provider.
    setup.advanceTime(30 * 60_000);
    setup.probe.mockResolvedValueOnce({ kind: "rate_limited", retryAfterMs: 45 * 60_000, message: "供应商请求受限（HTTP 429），请稍后重试。" });
    await setup.service.runScheduledProbe();
    expect(setup.state().phase).toBe("unavailable");
    expect(setup.providers[PROVIDER_ID]?.enabled).toBe(false);
    expect(setup.state().syncRuntime.consecutiveFailures).toBe(2);
  });

  it("pauses auto-sync immediately on 401/403/404 and skips outside active window", async () => {
    const setup = fixture({ nowMs: new Date(2026, 11, 6, 23, 30, 0).getTime() });
    await setup.save();
    await setup.service.updateAutoSync({
      ...defaultAutoSyncConfig(),
      enabled: true,
      activeWindow: { enabled: true, startHour: 9, endHour: 23 },
    }, setup.config);

    // Outside active window (23:30) -> skipped completely.
    await setup.service.runScheduledProbe();
    expect(setup.probe).not.toHaveBeenCalled();

    // Move inside active window (10:00 next day) -> 403 pauses auto-sync.
    setup.setNow(new Date(2026, 11, 7, 10, 0, 0).getTime());
    setup.probe.mockResolvedValueOnce({ kind: "auth_error", statusCode: 403, message: "认证失败（HTTP 403），请检查 API Key。" });
    await setup.service.runScheduledProbe();
    expect(setup.state().syncRuntime.pausedReason).toContain("HTTP 403");

    // Even after advancing an hour, paused auto-sync does not probe again.
    setup.advanceTime(60 * 60_000);
    await setup.service.runScheduledProbe();
    expect(setup.probe).toHaveBeenCalledTimes(1);
  });

  it("supports open_hook_only strategy closed by turn-failure verification and hook self-heal", async () => {
    const setup = fixture();
    await setup.save();
    await setup.service.updateAutoSync({
      ...defaultAutoSyncConfig(),
      enabled: true,
      openStrategy: "hook_only",
      hookSelfHeal: true,
    }, setup.config);

    // Initially unverified -> hook self-heal probes and enables seamlessly!
    setup.probe.mockResolvedValueOnce(openResult([{ id: "gpt-5", label: "gpt-5" }]));
    await expect(setup.service.assertAvailable(setup.config, "gpt-5", { allowSelfHeal: true })).resolves.toBeUndefined();
    expect(setup.state().phase).toBe("available");

    // In open_hook_only mode, scheduled auto probe does zero requests.
    setup.advanceTime(60 * 60_000);
    await setup.service.runScheduledProbe();
    expect(setup.probe).toHaveBeenCalledTimes(1);

    // Turn failure triggers verification -> site returned closed -> disables provider & re-enters closed watching!
    setup.probe.mockResolvedValueOnce({ kind: "closed", message: "供应商当前未开放有效模型列表（返回空列表）。" });
    await setup.service.verifyAfterTurnFailure(setup.config);
    expect(setup.state().phase).toBe("unavailable");
    expect(setup.providers[PROVIDER_ID]?.enabled).toBe(false);
    const status = await setup.service.status(setup.config);
    expect(status.sync.schedulerMode).toBe("watching_closed");
  });

  it("aborts an in-flight background probe immediately when the user saves or manually fetches", async () => {
    const started = deferred<void>();
    const setup = fixture();
    const saved = await setup.save();
    await setup.service.updateAutoSync({ ...defaultAutoSyncConfig(), enabled: true }, setup.config);

    setup.probe.mockImplementationOnce(async (_url, _key, options) => {
      started.resolve();
      return new Promise<ProbeResult>((_resolve, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });

    const bgProbe = setup.service.runScheduledProbe();
    await started.promise;

    setup.probe.mockResolvedValueOnce(openResult([{ id: "gpt-5", label: "gpt-5" }]));
    const manual = await setup.service.fetch(saved.revision, setup.config);
    await bgProbe;

    expect(manual.phase).toBe("available");
    expect(manual.sync.consecutiveFailures).toBe(0);
    expect(manual.models).toEqual([{ id: "gpt-5", label: "gpt-5" }]);
  });

  it("pushes live snapshots to status subscribers and validates active window rules", async () => {
    const setup = fixture();
    const controller = new AbortController();
    const received: Status[] = [];
    setup.service.subscribe(setup.config, async (snapshot) => { received.push(snapshot); }, controller.signal);

    await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(1));
    expect(received[0]?.phase).toBe("unconfigured");

    await setup.save();
    await vi.waitFor(() => expect(received.at(-1)?.phase).toBe("unverified"));

    await expectOperationError(
      setup.service.updateAutoSync({
        ...defaultAutoSyncConfig(),
        enabled: true,
        activeWindow: { enabled: true, startHour: 9, endHour: 9 },
      }, setup.config),
      "INVALID_AUTO_SYNC",
      "探测时间段的开始时间与结束时间不能相同。",
    );
    controller.abort();
  });
});

describe("direct endpoint failure reporting", () => {
  it("rejects malformed base URLs and invalid keys safely", async () => {
    const setup = fixture();
    await expectOperationError(setup.service.save({ revision: "initial", baseUrl: "https://supplier.example?" }, setup.config),
      "INVALID_BASE_URL", "BASE_URL 必须是 HTTP(S) 地址，不能包含账号、查询参数或片段。");
    expect(setup.patch).not.toHaveBeenCalled();

    const saved = await setup.save();
    for (const apiKey of ["\n", "test-key\r\n", "test-key\0"]) {
      await expectOperationError(setup.service.save({ revision: saved.revision, baseUrl: saved.baseUrl, apiKey }, setup.config),
        "INVALID_API_KEY", "请填写有效 API Key。");
    }
  });

  it("rejects discovery before credentials have been saved", async () => {
    const setup = fixture();
    await expectOperationError(setup.service.fetch("initial", setup.config),
      "UNCONFIGURED_CREDENTIALS", "请先保存 BASE_URL 和 API Key。");
    expect(setup.probe).not.toHaveBeenCalled();
  });

  it.each(["save", "fetch", "status"] as const)("redacts disk read errors from %s", async (method) => {
    const setup = fixture();
    const operations = {
      save: setup.save,
      fetch: () => setup.service.fetch("initial", setup.config),
      status: () => setup.service.status(setup.config),
    };
    vi.spyOn(setup.store, "read").mockRejectedValueOnce(new Error(`EACCES: open '${privateStatePath}'`));

    await expectOperationError(operations[method](), "STORAGE_FAILED", "无法读取本地插件状态，请检查状态文件权限或格式。");
    expect(setup.patch).not.toHaveBeenCalled();
    expect(setup.probe).not.toHaveBeenCalled();
  });

  it("redacts disk write errors from save", async () => {
    const setup = fixture();
    vi.mocked(setup.store.write).mockRejectedValueOnce(new Error(`ENOSPC: write '${privateStatePath}'`));

    await expectOperationError(setup.save(), "STORAGE_FAILED", "无法写入本地插件状态，请检查磁盘空间或权限后重试。");
    expect(setup.state()).toEqual(emptyState());
    expect(setup.providers[PROVIDER_ID]?.enabled).toBe(false);
  });

  it("reports a provider conflict without patching or discovering models", async () => {
    const setup = fixture();
    const saved = await setup.save();
    const unrelated = { label: "User configuration", enabled: true };
    setup.providers[PROVIDER_ID] = unrelated;
    setup.patch.mockClear();

    const result = await setup.service.fetch(saved.revision, setup.config);
    expect(result).toMatchObject({
      phase: "unavailable",
      models: [],
      error: "codex-direct 已被其他配置占用，插件不会覆盖它。",
      sync: { lastProbeKind: "config_conflict", pausedReason: "codex-direct 已被其他配置占用，插件不会覆盖它。" },
    });
    expect(setup.patch).not.toHaveBeenCalled();
    expect(setup.probe).not.toHaveBeenCalled();
    expect(setup.providers[PROVIDER_ID]).toEqual(unrelated);
  });

  it("reports an available catalog as unavailable when the provider config cannot be read", async () => {
    const setup = fixture();
    const saved = await setup.save();
    await setup.service.fetch(saved.revision, setup.config);
    vi.spyOn(setup.config, "get").mockRejectedValueOnce(new Error("sensitive config read details"));

    await expect(setup.service.status(setup.config)).resolves.toMatchObject({
      phase: "unavailable", models: [], error: "无法读取 Paseo 供应商配置。",
    });
    expect(setup.state().phase).toBe("available");
  });
});
