import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginRpcContract, PluginSubscriptionContract, RpcInput, RpcOutput } from "@getpaseo/plugin";
import type {
  PluginHookContext,
  PluginHookPayload,
  PluginHookResult,
  PluginHooks,
  PluginServerContext,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { expect, it, onTestFinished, vi } from "vitest";
import contribute from "../index.server";
import {
  defaultAutoSyncConfig,
  catalogRefreshRpc,
  fetchRpc,
  PROVIDER_ID,
  saveRpc,
  statusRpc,
  statusSubscription,
  updateAutoSyncRpc,
  type Status,
} from "../shared/contracts";

vi.mock("./model-sync", () => ({ resolveModelSyncCatalog: async () => null }));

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
  const subscriptionHandlers = new Map<
    PluginSubscriptionContract,
    (input: unknown, push: (event: unknown) => Promise<void>, signal: AbortSignal) => void | Promise<void>
  >();
  const notifySend = vi.fn(async () => ({ status: "sent" as const, notificationId: "notif-1" }));
  const unused = () => { throw new Error("Unexpected plugin registration"); };
  const server: PluginServerContext = {
    handle(contract, handler) {
      if ("output" in contract) {
        const rpcHandler = handler as (input: unknown, context: { paseo: PaseoApi }) => Promise<unknown>;
        rpcHandlers.set(contract, async (input) => rpcHandler(contract.input.parse(input), { paseo }));
        return;
      }
      const subHandler = handler as (
        input: unknown,
        context: { paseo: PaseoApi; push(event: unknown): Promise<void>; signal: AbortSignal },
      ) => void | Promise<void>;
      subscriptionHandlers.set(contract, (input, push, signal) =>
        subHandler(contract.input.parse(input), { paseo, push, signal }),
      );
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
    notifications: { send: notifySend },
  };
  cleanup = contribute(server);

  async function callRpc<
    Contract extends typeof statusRpc | typeof saveRpc | typeof fetchRpc | typeof updateAutoSyncRpc | typeof catalogRefreshRpc,
  >(contract: Contract, input: RpcInput<Contract>) {
    const handler = rpcHandlers.get(contract);
    if (!handler) throw new Error(`RPC was not registered: ${contract.name}`);
    return contract.output.parse(await handler(input)) as RpcOutput<Contract>;
  }

  function openStatusSubscription() {
    const handler = subscriptionHandlers.get(statusSubscription);
    if (!handler) throw new Error("statusSubscription was not registered");
    const controller = new AbortController();
    const events: Status[] = [];
    const result = handler({}, async (event) => {
      events.push(statusSubscription.event.parse(event));
    }, controller.signal);
    expect(result).toBeUndefined();
    return { events, close: () => controller.abort() };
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

  return { callRpc, openStatusSubscription, runHook, openSession, home, notifySend, configApi };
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

it("lets Model Sync refresh the upstream without receiving credentials, including recovery", async () => {
  const { callRpc } = await fixture();
  let available = false;
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (_url, input) => {
    expect(input?.headers).toMatchObject({
      Authorization: "Bearer test-key", "x-openai-actor-authorization": "local-image-extension",
    });
    return available ? Response.json({ data: [{ id: "gpt-6.1-sol" }] }) : new Response(null, { status: 401 });
  }));
  const initial = await callRpc(statusRpc, {});
  await callRpc(saveRpc, { revision: initial.revision, baseUrl: "https://supplier.example", apiKey: "test-key" });
  const down = await callRpc(catalogRefreshRpc, {});
  expect(down).toMatchObject({ available: false, models: [] });
  expect(JSON.stringify(down)).not.toContain("test-key");
  available = true;
  await expect(callRpc(catalogRefreshRpc, {})).resolves.toEqual({
    available: true, error: null, models: [{ id: "gpt-6.1-sol", label: "gpt-6.1-sol" }],
  });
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

it("streams live status updates and supports updateAutoSync, self-heal, and turn-failure verification", async () => {
  const { callRpc, openStatusSubscription, runHook, home } = await fixture();
  const fetchModels = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: "gpt-5" }] }));
  vi.stubGlobal("fetch", fetchModels);

  const stream = openStatusSubscription();
  await vi.waitFor(() => expect(stream.events.length).toBeGreaterThanOrEqual(1));
  expect(stream.events[0]?.phase).toBe("unconfigured");

  const saved = await callRpc(saveRpc, {
    revision: stream.events[0]!.revision,
    baseUrl: "https://supplier.example",
    apiKey: "test-key",
  });
  const updated = await callRpc(updateAutoSyncRpc, {
    ...defaultAutoSyncConfig(),
    enabled: true,
    openStrategy: "hook_only",
    hookSelfHeal: true,
  });
  expect(updated.autoSync).toMatchObject({ enabled: true, openStrategy: "hook_only", hookSelfHeal: true });
  expect(updated.revision).toBe(saved.revision);

  // Creating an agent triggers cooldown-gated hook self-heal when unverified.
  await expect(runHook("agent.create.before", {
    request: { config: { provider: PROVIDER_ID, cwd: home, model: "gpt-5" }, workspaceId: null },
  })).resolves.toBeUndefined();
  expect((await callRpc(statusRpc, {})).phase).toBe("available");

  // Completed turns or unrelated providers do not trigger extra probes.
  const callsBefore = fetchModels.mock.calls.length;
  await runHook("agent.turn.after", {
    agent: {
      id: "a1", workspaceId: null, parentAgentId: null, provider: PROVIDER_ID,
      cwd: home, title: null, background: false, metadata: {},
    },
    turnId: "t1",
    outcome: { kind: "completed" },
  });
  await runHook("agent.turn.after", {
    agent: {
      id: "a2", workspaceId: null, parentAgentId: null, provider: "codex",
      cwd: home, title: null, background: false, metadata: {},
    },
    turnId: "t2",
    outcome: { kind: "failed", error: { message: "boom" } },
  });
  expect(fetchModels.mock.calls.length).toBe(callsBefore);

  await vi.waitFor(() => expect(stream.events.at(-1)?.phase).toBe("available"));
  stream.close();
});

it("allows creating and resuming agents with models added via Model Sync and preserves them on refetch", async () => {
  const { callRpc, runHook, openSession, home, configApi } = await fixture();
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: "remote-model" }] })));

  const initial = await callRpc(statusRpc, {});
  const saved = await callRpc(saveRpc, { revision: initial.revision, baseUrl: "https://supplier.example", apiKey: "test-key" });
  await callRpc(fetchRpc, { revision: saved.revision });

  // Simulate Model Sync patching providers["codex-direct"].models with a custom model.
  const currentProvider = (await configApi.get()).config.providers?.[PROVIDER_ID] as Record<string, unknown>;
  await configApi.patch({
    providers: {
      [PROVIDER_ID]: {
        ...currentProvider,
        models: [
          { id: "remote-model", label: "remote-model", isDefault: true },
          {
            id: "custom-via-model-sync",
            label: "Custom Model",
            thinkingOptions: [{ id: "high", label: "High", isDefault: true }],
          },
        ],
        additionalModels: [],
      },
    },
  });

  await expect(runHook("agent.create.before", {
    request: { config: { provider: PROVIDER_ID, cwd: home, model: "custom-via-model-sync" }, workspaceId: null },
  })).resolves.toBeUndefined();
  await expect(openSession()).resolves.toBeUndefined();

  const refetched = await callRpc(fetchRpc, { revision: saved.revision });
  expect(refetched.models).toEqual([
    { id: "remote-model", label: "remote-model" },
    { id: "custom-via-model-sync", label: "Custom Model" },
  ]);
  await expect(runHook("agent.create.before", {
    request: { config: { provider: PROVIDER_ID, cwd: home, model: "custom-via-model-sync" }, workspaceId: null },
  })).resolves.toBeUndefined();
});
