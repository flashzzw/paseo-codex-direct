import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginRpcContract, RpcInput } from "@getpaseo/plugin";
import type { PluginHookContext, PluginHookPayload, PluginHookResult, PluginHooks, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { expect, it, onTestFinished, vi } from "vitest";
import contribute from "../index.server";
import { fetchRpc, PROVIDER_ID, saveRpc, statusRpc } from "../shared/contracts";

type ConfigApi = PaseoApi["config"];
type HookHandlers = {
  [Name in keyof PluginHooks]?: (payload: PluginHookPayload<Name>, context: PluginHookContext) => Promise<PluginHookResult<Name>>;
};

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "codex-direct-entry-"));
  let cleanup: ReturnType<typeof contribute> | undefined;
  onTestFinished(async () => {
    try {
      if (cleanup) await expect(cleanup()).resolves.toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });
  vi.stubEnv("PASEO_HOME", home);
  vi.stubEnv("CODEX_HOME", home);

  const config: Awaited<ReturnType<ConfigApi["get"]>>["config"] = {
    mcp: { injectIntoAgents: false },
    browserTools: { enabled: false },
    providers: {},
    metadataGeneration: { providers: [] },
    autoArchiveAfterMerge: false,
    enableTerminalAgentHooks: false,
    appendSystemPrompt: "",
  };
  const configApi: ConfigApi = {
    get: async () => ({ requestId: "get", config: structuredClone(config) }),
    patch: async ({ providers }) => {
      config.providers = { ...config.providers, ...providers };
      return { requestId: "patch", config: structuredClone(config) };
    },
  };
  const paseo = { config: configApi } as PaseoApi;
  const hookContext: PluginHookContext = { paseo, signal: new AbortController().signal };
  const hooks: HookHandlers = {};
  const rpcHandlers = new Map<PluginRpcContract, (input: unknown) => Promise<unknown>>();
  const unused = () => { throw new Error("Unexpected plugin registration"); };
  const server: PluginServerContext = {
    handle(contract, handler) {
      if (!("output" in contract)) throw new Error(`Unexpected subscription: ${contract.name}`);
      rpcHandlers.set(contract, async (input) => handler(contract.input.parse(input), { ...hookContext, push: unused }));
    },
    addHook(name, handler) {
      hooks[name] = handler;
      return () => { delete hooks[name]; };
    },
    before: unused,
    on: unused,
    registerSettings: unused,
    registerProvider: unused,
    registerUsageSource: unused,
    registerWorktreeManager: unused,
    registerTunnelProvider: unused,
    notifications: { send: unused },
  };
  cleanup = contribute(server);

  async function callRpc<Contract extends typeof statusRpc | typeof saveRpc | typeof fetchRpc>(contract: Contract, input: RpcInput<Contract>) {
    const handler = rpcHandlers.get(contract);
    if (!handler) throw new Error(`RPC was not registered: ${contract.name}`);
    return contract.output.parse(await handler(input));
  }

  async function runHook<Name extends keyof PluginHooks>(name: Name, payload: PluginHookPayload<Name>) {
    const hook = hooks[name];
    if (!hook) throw new Error(`Hook was not registered: ${name}`);
    return hook(payload, hookContext);
  }

  function openSession(overrides: Partial<PluginSessionOpenRequest> = {}) {
    return runHook("agent.open.before", {
      request: {
        agentId: "agent-test", workspaceId: null, provider: PROVIDER_ID, cwd: home,
        purpose: "interactive", reason: "resume", title: null, background: false,
        labels: {}, metadata: {}, tools: [], env: {}, mcpServers: {}, ...overrides,
      },
    });
  }

  return { callRpc, runHook, openSession, home };
}

it("registers the RPCs and validates the requested model before creating an agent", async () => {
  const { callRpc, runHook, openSession, home } = await fixture();
  const fetchModels = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: "test-model" }] }));
  vi.stubGlobal("fetch", fetchModels);

  const initial = await callRpc(statusRpc, {});
  expect(initial).toMatchObject({ providerId: PROVIDER_ID, phase: "unconfigured" });
  const saved = await callRpc(saveRpc, { revision: initial.revision, baseUrl: "https://supplier.example", apiKey: "test-key" });
  expect(saved).toMatchObject({ phase: "unverified", hasApiKey: true });
  expect(fetchModels).not.toHaveBeenCalled();
  const fetched = await callRpc(fetchRpc, { revision: saved.revision });
  expect(fetched).toMatchObject({ phase: "available", models: [{ id: "test-model", label: "test-model" }] });
  expect(await callRpc(statusRpc, {})).toEqual(fetched);

  const createAgent = (model: string) => runHook("agent.create.before", {
    request: { config: { provider: PROVIDER_ID, cwd: home, model }, workspaceId: null },
  });
  await expect(createAgent("test-model")).resolves.toBeUndefined();
  await expect(createAgent("missing-model")).rejects.toThrow("所选模型不在当前供应商列表中，请重新选择。");
  await expect(openSession()).resolves.toBeUndefined();
});

it("only blocks interactive resumption of an unavailable Codex Direct session", async () => {
  const { callRpc, openSession } = await fixture();
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(null, { status: 401 })));
  const initial = await callRpc(statusRpc, {});
  const saved = await callRpc(saveRpc, { revision: initial.revision, baseUrl: "https://supplier.example", apiKey: "test-key" });
  await expect(callRpc(fetchRpc, { revision: saved.revision })).resolves.toMatchObject({ phase: "unavailable" });

  await expect(openSession()).rejects.toThrow("Codex Direct 当前不可用，请在插件设置中手动获取模型。");
  await expect(openSession({ purpose: "history" })).resolves.toBeUndefined();
  await expect(openSession({ reason: "refresh" })).resolves.toBeUndefined();
  await expect(openSession({ reason: "create" })).resolves.toBeUndefined();
  await expect(openSession({ reason: "import" })).resolves.toBeUndefined();
  await expect(openSession({ provider: "codex" })).resolves.toBeUndefined();
});
