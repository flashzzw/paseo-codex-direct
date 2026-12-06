import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PaseoApi } from "@getpaseo/client";
import { OperationError, PROVIDER_DESCRIPTION, PROVIDER_ID, type ErrorCode, type Model } from "../shared/contracts";
import { CatalogError } from "./catalog";
import { DirectService } from "./service";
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

function fixture(
  discover = vi.fn(async (): Promise<Model[]> => [{ id: "test-model", label: "test-model" }]),
  readThinkingOptions: ConstructorParameters<typeof DirectService>[2] = async () => new Map(),
) {
  let state = emptyState();
  const store: Store = {
    read: async () => structuredClone(state),
    write: vi.fn(async (next) => { state = structuredClone(next); }),
  };
  const providers: Record<string, Record<string, unknown>> = { codex: { label: "Existing", models: [{ id: "existing-model" }] } };
  const patch = vi.fn(async (input: { providers: Record<string, Record<string, unknown>> }) => {
    for (const [id, changes] of Object.entries(input.providers)) providers[id] = { ...providers[id], ...changes };
    return { config: { providers: structuredClone(providers) } };
  });
  const config = {
    get: async () => ({ config: { providers: structuredClone(providers) } }),
    patch,
  } as unknown as PaseoApi["config"];
  const service = new DirectService(store, discover, readThinkingOptions);
  const save = () => service.save({ revision: "initial", baseUrl: "https://supplier.example/v1/", apiKey: "private-test-key" }, config);
  return { service, config, store, discover, providers, patch, save, state: () => state };
}

describe("direct endpoint lifecycle", () => {
  it("does not contact the supplier until explicitly requested and never returns the secret", async () => {
    const setup = fixture();
    expect((await setup.service.status(setup.config)).phase).toBe("unconfigured");
    const saved = await setup.save();
    expect(saved).toMatchObject({ baseUrl: "https://supplier.example/v1", phase: "unverified", hasApiKey: true, models: [] });
    expect(JSON.stringify(saved)).not.toContain("private-test-key");
    expect(setup.discover).not.toHaveBeenCalled();
    expect(setup.providers[PROVIDER_ID]).toMatchObject({ enabled: false, models: [], additionalModels: [] });
    expect(setup.providers.codex).toEqual({ label: "Existing", models: [{ id: "existing-model" }] });
  });

  it("enables a native Codex provider only after successful manual discovery", async () => {
    const setup = fixture();
    const saved = await setup.save();
    const result = await setup.service.fetch(saved.revision, setup.config);
    expect(result.phase).toBe("available");
    expect(setup.discover).toHaveBeenCalledExactlyOnceWith("https://supplier.example/v1", "private-test-key", expect.anything());
    expect(setup.providers[PROVIDER_ID]).toMatchObject({
      extends: "codex", enabled: true, description: PROVIDER_DESCRIPTION,
      env: { OPENAI_BASE_URL: "https://supplier.example/v1", OPENAI_API_KEY: "private-test-key" },
      command: ["codex", "-c", 'model="test-model"'],
      models: [{ id: "test-model", label: "test-model", isDefault: true }], additionalModels: [],
    });
    await expect(setup.service.assertAvailable(setup.config, "test-model")).resolves.toBeUndefined();
    await expect(setup.service.assertAvailable(setup.config, "other-model")).rejects.toThrow("不在当前供应商列表");
  });

  it("publishes thinking options for exact catalog matches without adding other models", async () => {
    const directory = await mkdtemp(join(tmpdir(), "codex-direct-thinking-"));
    const cache = join(directory, "models_cache.json");
    const setup = fixture(vi.fn(async () => [
      { id: "test-model", label: "test-model" },
      { id: "vendor/test-model", label: "vendor/test-model" },
    ]), () => readCodexThinkingOptions(cache));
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

  it("clears an old catalog and disables the provider after a failed refresh", async () => {
    const setup = fixture();
    const saved = await setup.save();
    await setup.service.fetch(saved.revision, setup.config);
    setup.discover.mockRejectedValueOnce(new CatalogError("认证失败（HTTP 401）"));
    const result = await setup.service.fetch(saved.revision, setup.config);
    expect(result).toMatchObject({ phase: "unavailable", error: "认证失败（HTTP 401）", models: [] });
    expect(setup.providers[PROVIDER_ID]).toMatchObject({ enabled: false, models: [], additionalModels: [] });
    await expect(setup.service.assertAvailable(setup.config)).rejects.toThrow("当前不可用");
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

  it("invalidates successful verification when the credentials change", async () => {
    const setup = fixture();
    const saved = await setup.save();
    await setup.service.fetch(saved.revision, setup.config);
    const updated = await setup.service.save({ revision: saved.revision, baseUrl: saved.baseUrl, apiKey: "replacement-key" }, setup.config);
    expect(updated).toMatchObject({ phase: "unverified", models: [], checkedAt: null });
    expect(setup.providers[PROVIDER_ID]?.enabled).toBe(false);
    expect(setup.discover).toHaveBeenCalledTimes(1);
    await expectOperationError(setup.service.fetch(saved.revision, setup.config),
      "REVISION_CONFLICT", "配置已更新，请刷新后重新获取模型。");
  });

  it("does not reuse a saved credential at a newly entered endpoint", async () => {
    const setup = fixture();
    const saved = await setup.save();
    await expectOperationError(setup.service.save({ revision: saved.revision, baseUrl: "https://another.example" }, setup.config),
      "API_KEY_REQUIRED_FOR_NEW_URL", "更换 BASE_URL 时请重新填写 API Key，避免将原密钥发送到其他地址。");
    expect(setup.state().baseUrl).toBe(saved.baseUrl);
    expect(setup.discover).not.toHaveBeenCalled();
  });

  it("preserves the key when left blank for the same endpoint", async () => {
    const setup = fixture();
    const saved = await setup.save();
    const updated = await setup.service.save({ revision: saved.revision, baseUrl: saved.baseUrl }, setup.config);
    expect(updated.hasApiKey).toBe(true);
    expect(setup.state().apiKey).toBe("private-test-key");
  });

  it("preserves a verified catalog when saving an equivalent connection", async () => {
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
    setup.providers[PROVIDER_ID]!.env = { OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: setup.state().apiKey };
    setup.patch.mockClear();
    vi.mocked(setup.store.write).mockClear();

    const result = await setup.service.save({ revision: saved.revision, baseUrl: "https://SUPPLIER.example" }, setup.config);

    expect(result).toEqual({ ...available, baseUrl });
    expect(setup.patch).not.toHaveBeenCalled();
    expect(setup.store.write).not.toHaveBeenCalled();
    expect(setup.discover).toHaveBeenCalledTimes(1);
  });

  it("does not report interrupted discovery while the checking state is being persisted", async () => {
    const setup = fixture();
    const saved = await setup.save();
    const written = deferred<void>();
    const release = deferred<void>();
    const originalWrite = setup.store.write;
    setup.store.write = async (state) => {
      await originalWrite(state);
      if (state.phase === "checking") {
        written.resolve();
        await release.promise;
      }
    };
    const fetching = setup.service.fetch(saved.revision, setup.config);
    await written.promise;
    const reading = setup.service.status(setup.config);
    await Promise.resolve();
    release.resolve();
    await fetching;
    expect((await reading).phase).not.toBe("unavailable");
  });

  it("returns checking during discovery without waiting for the supplier", async () => {
    const started = deferred<void>();
    const release = deferred<Model[]>();
    const setup = fixture(vi.fn(async () => {
      started.resolve();
      return release.promise;
    }));
    const saved = await setup.save();
    const fetching = setup.service.fetch(saved.revision, setup.config);
    await started.promise;
    try {
      expect(await setup.service.status(setup.config)).toMatchObject({ phase: "checking", models: [], error: null });
    } finally {
      release.resolve([{ id: "test-model", label: "test-model" }]);
      await fetching;
    }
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

  it("rejects a model catalog changed by another tool", async () => {
    const setup = fixture();
    const saved = await setup.save();
    await setup.service.fetch(saved.revision, setup.config);
    setup.providers[PROVIDER_ID]!.models = [{ id: "wrong-supplier-model" }];
    const status = await setup.service.status(setup.config);
    expect(status).toMatchObject({ phase: "unavailable", models: [] });
    await expect(setup.service.assertAvailable(setup.config)).rejects.toThrow("当前不可用");
  });

  it("reports a provider command changed by another tool as unavailable", async () => {
    const setup = fixture();
    const saved = await setup.save();
    await expect(setup.service.fetch(saved.revision, setup.config)).resolves.toMatchObject({ phase: "available" });
    setup.providers[PROVIDER_ID]!.command = ["codex", "-c", 'model="another-model"'];

    expect(await setup.service.status(setup.config)).toMatchObject({
      phase: "unavailable", error: "供应商配置已被修改，请重新获取模型。", models: [],
    });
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

  it("reports an interrupted discovery after restart without automatically retrying", async () => {
    const setup = fixture();
    await setup.save();
    await setup.store.write({ ...setup.state(), phase: "checking" });
    const status = await setup.service.status(setup.config);
    expect(status).toMatchObject({ phase: "unavailable", models: [] });
    expect(status.error).toContain("已中断");
    expect(setup.discover).not.toHaveBeenCalled();
  });
});

describe("direct endpoint failure reporting", () => {
  it("rejects malformed base URLs with the safe validation message", async () => {
    const setup = fixture();
    await expectOperationError(setup.service.save({ revision: "initial", baseUrl: "https://supplier.example?" }, setup.config),
      "INVALID_BASE_URL", "BASE_URL 必须是 HTTP(S) 地址，不能包含账号、查询参数或片段。");
    expect(setup.patch).not.toHaveBeenCalled();
  });

  it.each(["\n", "test-key\r\n", "test-key\0"])("rejects an explicitly invalid key even when a valid key is saved: %j", async (apiKey) => {
    const setup = fixture();
    const saved = await setup.save();
    await expectOperationError(setup.service.save({ revision: saved.revision, baseUrl: saved.baseUrl, apiKey }, setup.config),
      "INVALID_API_KEY", "请填写有效 API Key。");
    expect(setup.patch).toHaveBeenCalledTimes(1);
  });

  it.each(["", "invalid\nkey"])("rejects a missing or invalid stored key when no key is entered: %j", async (apiKey) => {
    const setup = fixture();
    await setup.store.write({ ...setup.state(), baseUrl: "https://supplier.example/v1", apiKey });
    await expectOperationError(setup.service.save({ revision: "initial", baseUrl: "https://supplier.example" }, setup.config),
      "INVALID_API_KEY", "请填写有效 API Key。");
    expect(setup.patch).not.toHaveBeenCalled();
  });

  it("rejects discovery before credentials have been saved", async () => {
    const setup = fixture();
    await expectOperationError(setup.service.fetch("initial", setup.config),
      "UNCONFIGURED_CREDENTIALS", "请先保存 BASE_URL 和 API Key。");
    expect(setup.discover).not.toHaveBeenCalled();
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
    expect(setup.discover).not.toHaveBeenCalled();
  });

  it("redacts disk write errors from save", async () => {
    const setup = fixture();
    vi.mocked(setup.store.write).mockRejectedValueOnce(new Error(`ENOSPC: write '${privateStatePath}'`));

    await expectOperationError(setup.save(), "STORAGE_FAILED", "无法写入本地插件状态，请检查磁盘空间或权限后重试。");
    expect(setup.state()).toEqual(emptyState());
    expect(setup.providers[PROVIDER_ID]?.enabled).toBe(false);
  });

  it("returns a safe configuration error code when saving fails", async () => {
    const setup = fixture();
    setup.patch.mockRejectedValueOnce(new Error("sensitive config patch details"));

    await expectOperationError(setup.save(), "CONFIG_FAILED", "无法更新 Paseo 供应商配置，请重新获取模型。");
    expect(setup.state()).toEqual(emptyState());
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

  it("reports a provider conflict without retrying the patch or discovering models", async () => {
    const setup = fixture();
    const saved = await setup.save();
    const unrelated = { label: "User configuration", enabled: true };
    setup.providers[PROVIDER_ID] = unrelated;
    setup.patch.mockClear();
    const get = vi.spyOn(setup.config, "get");

    await expect(setup.service.fetch(saved.revision, setup.config)).resolves.toMatchObject({
      phase: "unavailable", models: [], error: "codex-direct 已被其他配置占用，插件不会覆盖它。",
    });
    expect(get).toHaveBeenCalledTimes(1);
    expect(setup.patch).not.toHaveBeenCalled();
    expect(setup.discover).not.toHaveBeenCalled();
    expect(setup.providers[PROVIDER_ID]).toEqual(unrelated);
    expect(setup.state().phase).toBe("unavailable");
  });

  it("handles a configuration patch failure before discovery and retries disabling the provider", async () => {
    const setup = fixture();
    const saved = await setup.save();
    await setup.service.fetch(saved.revision, setup.config);
    setup.discover.mockClear();
    setup.patch.mockClear();
    setup.patch.mockRejectedValueOnce(new Error("sensitive config patch details"));

    await expect(setup.service.fetch(saved.revision, setup.config)).resolves.toMatchObject({
      phase: "unavailable", models: [], error: "无法更新 Paseo 供应商配置，请重新获取模型。",
    });
    expect(setup.discover).not.toHaveBeenCalled();
    expect(setup.patch).toHaveBeenCalledTimes(2);
    expect(setup.providers[PROVIDER_ID]).toMatchObject({ enabled: false, models: [] });
    expect(setup.state().phase).toBe("unavailable");
  });

  it("redacts both disk write errors when checking and unavailable cannot be persisted", async () => {
    const setup = fixture();
    const saved = await setup.save();
    const write = vi.mocked(setup.store.write);
    write.mockClear();
    write.mockRejectedValueOnce(new Error(`EACCES: open '${privateStatePath}'`));
    write.mockRejectedValueOnce(new Error(`ENOSPC: write '${privateStatePath}'`));

    const result = await setup.service.fetch(saved.revision, setup.config);

    expect(result).toMatchObject({
      phase: "unavailable", models: [], checkedAt: expect.any(String),
      error: "模型获取或 Paseo 配置更新失败，请重试。 本地状态保存失败，请检查磁盘空间或权限。",
    });
    expect(JSON.stringify(result)).not.toContain(privateStatePath);
    expect(write.mock.calls.map(([state]) => state.phase)).toEqual(["checking", "unavailable"]);
    expect(setup.discover).not.toHaveBeenCalled();
    expect(setup.providers[PROVIDER_ID]?.enabled).toBe(false);
  });
});
