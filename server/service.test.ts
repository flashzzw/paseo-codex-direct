import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PaseoApi } from "@getpaseo/client";
import { PROVIDER_DESCRIPTION, PROVIDER_ID, type Model } from "../shared/contracts";
import { CatalogError } from "./catalog";
import { DirectService } from "./service";
import { emptyState, type State, type Store } from "./store";
import { readCodexThinkingOptions } from "./thinking-options";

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

  it("invalidates successful verification when the credentials change", async () => {
    const setup = fixture();
    const saved = await setup.save();
    await setup.service.fetch(saved.revision, setup.config);
    const updated = await setup.service.save({ revision: saved.revision, baseUrl: saved.baseUrl, apiKey: "replacement-key" }, setup.config);
    expect(updated).toMatchObject({ phase: "unverified", models: [], checkedAt: null });
    expect(setup.providers[PROVIDER_ID]?.enabled).toBe(false);
    expect(setup.discover).toHaveBeenCalledTimes(1);
    await expect(setup.service.fetch(saved.revision, setup.config)).rejects.toThrow("配置已更新");
  });

  it("does not reuse a saved credential at a newly entered endpoint", async () => {
    const setup = fixture();
    const saved = await setup.save();
    await expect(setup.service.save({ revision: saved.revision, baseUrl: "https://another.example" }, setup.config)).rejects.toThrow("重新填写 API Key");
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

  it("serializes simultaneous edits and rejects an outdated revision", async () => {
    const setup = fixture();
    const results = await Promise.allSettled([setup.save(), setup.save()]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(setup.patch).toHaveBeenCalledTimes(1);
  });

  it("refuses to overwrite an unrelated provider using the same id", async () => {
    const setup = fixture();
    setup.providers[PROVIDER_ID] = { label: "User configuration", env: { OPENAI_API_KEY: "unrelated" } };
    await expect(setup.save()).rejects.toThrow("不会覆盖");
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

  it("does not leave the provider enabled if persisting success fails", async () => {
    const setup = fixture();
    const saved = await setup.save();
    const originalWrite = setup.store.write;
    setup.store.write = async (state: State) => {
      if (state.phase === "available") throw new Error("disk error with sensitive content");
      await originalWrite(state);
    };
    const result = await setup.service.fetch(saved.revision, setup.config);
    expect(result.phase).toBe("unavailable");
    expect(result.error).not.toContain("sensitive");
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
