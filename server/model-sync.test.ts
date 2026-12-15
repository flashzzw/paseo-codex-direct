import { expect, it, vi } from "vitest";
import { resolveModelSyncCatalog } from "./model-sync";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("./connection", () => ({
  withLocalPaseo: async (_home: string, work: (paseo: unknown, client: unknown) => Promise<unknown>) =>
    work({}, { invokePluginRpc: invoke, listPlugins: async () => [{ id: "model-sync" }] }),
}));

it("retains imported capabilities and review model across the versioned resolver boundary", async () => {
  const metadata = { contextLimit: 200000, modalitiesInput: ["text"], costInput: 2 };
  invoke.mockResolvedValueOnce({
    models: [{ id: "sol", label: "Sol", metadata }], reviewModelId: "sol",
  });
  await expect(resolveModelSyncCatalog("/unused", [])).resolves.toEqual({
    models: [{ id: "sol", label: "Sol", metadata }], reviewModelId: "sol",
  });
  expect(invoke).toHaveBeenLastCalledWith("model-sync", "model-sync.resolve-codex-direct-catalog-v2", { models: [] });
});

it("keeps older Model Sync installations working without hiding resolver errors", async () => {
  invoke.mockRejectedValueOnce(new Error("Unknown RPC method: model-sync.resolve-codex-direct-catalog-v2"))
    .mockResolvedValueOnce({ models: [{ id: "old", label: "Old" }] });
  await expect(resolveModelSyncCatalog("/unused", [])).resolves.toEqual({ models: [{ id: "old", label: "Old" }] });
  expect(invoke).toHaveBeenLastCalledWith("model-sync", "model-sync.resolve-codex-direct-catalog-v1", { models: [] });
  invoke.mockRejectedValueOnce(new Error("settings unavailable"));
  await expect(resolveModelSyncCatalog("/unused", [])).rejects.toThrow("settings unavailable");
});
