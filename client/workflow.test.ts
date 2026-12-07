import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  apiKeyInputSchema,
  defaultAutoSyncConfig,
  defaultSyncStatus,
  OperationError,
  saveInputSchema,
  type ErrorCode,
  type ErrorKind,
  type Model,
  type Status,
} from "../shared/contracts";
import {
  classifyOperationError,
  deriveConnectionDraft,
  describeSchedulerSummary,
  filterModelCatalog,
  formatActiveWindowRange,
  inspectBaseUrl,
  validateActiveWindow,
} from "./workflow";

const INVALID_URL = "BASE_URL 不是有效地址。";

function status(overrides: Partial<Status> = {}): Status {
  return {
    revision: "revision-1", baseUrl: "", phase: "unconfigured", checkedAt: null, error: null,
    models: [], hasApiKey: false, providerId: "codex-direct",
    autoSync: defaultAutoSyncConfig(),
    sync: defaultSyncStatus({ hostTimeZone: "Asia/Shanghai" }),
    ...overrides,
  };
}

const saved = status({ baseUrl: "https://example.test/v1", hasApiKey: true, phase: "available" });

describe("deriveConnectionDraft", () => {
  it("allows fetching a saved endpoint whose path contains @", () => {
    const baseUrl = "https://example.test/path@value/v1";
    expect(deriveConnectionDraft(status({ ...saved, baseUrl }), { baseUrl, apiKey: "" }))
      .toMatchObject({ dirty: false, canFetchSaved: true });
  });

  it("keeps an untouched empty form quiet and disables all actions", () => {
    expect(deriveConnectionDraft(status(), { baseUrl: "", apiKey: "" })).toEqual({
      baseUrlInspection: inspectBaseUrl(""), normalizedBaseUrl: null, modelsEndpoint: null,
      isEquivalentUrl: false, endpointChanged: false, hasTypedApiKey: false, dirty: false,
      requiresNewApiKey: true, baseUrlError: null, apiKeyError: null,
      apiKeyPlaceholder: "输入供应商 API Key",
      apiKeyHint: "密钥仅保存在此主机本地（0600 权限），不会回显到客户端。",
      baseUrlHint: "不含 /models 或 /responses；省略 /v1 时会自动补齐。",
      canSave: false, canSaveAndFetch: false, canFetchSaved: false, canDiscard: false, savePayload: null,
    });
  });

  it("requires both fields for a new connection and includes the current revision", () => {
    expect(deriveConnectionDraft(status(), { baseUrl: "https://example.test", apiKey: "" })).toMatchObject({
      dirty: true, requiresNewApiKey: true, canSave: false, canSaveAndFetch: false, canFetchSaved: false, savePayload: null,
    });
    expect(deriveConnectionDraft(status({ revision: "revision-2" }), { baseUrl: " https://example.test/ ", apiKey: " key-1 " })).toMatchObject({
      normalizedBaseUrl: "https://example.test/v1", modelsEndpoint: "https://example.test/v1/models",
      baseUrlHint: "模型目录请求地址：https://example.test/v1/models",
      dirty: true, hasTypedApiKey: true, endpointChanged: false, requiresNewApiKey: true,
      canSave: true, canSaveAndFetch: true, canFetchSaved: false, canDiscard: true,
      savePayload: { revision: "revision-2", baseUrl: "https://example.test/", apiKey: "key-1" },
    });
  });

  it.each(["", "   "])("only shows the empty-address error after typing a key: %j", (baseUrl) => {
    expect(deriveConnectionDraft(status(), { baseUrl, apiKey: "" }).baseUrlError).toBeNull();
    expect(deriveConnectionDraft(status(), { baseUrl, apiKey: "key" })).toMatchObject({
      baseUrlError: "请填写 API 基础地址。", dirty: true, canSave: false, canFetchSaved: false, savePayload: null,
    });
  });

  it("allows fetching the saved connection without exposing or resubmitting its key", () => {
    expect(deriveConnectionDraft(saved, { baseUrl: saved.baseUrl, apiKey: "" })).toMatchObject({
      isEquivalentUrl: true, endpointChanged: false, hasTypedApiKey: false, dirty: false, requiresNewApiKey: false,
      apiKeyPlaceholder: "密钥已保存；留空保持不变",
      apiKeyHint: "已保存的密钥不会回显；仅在轮换密钥或更换地址时填写。",
      baseUrlHint: "模型目录请求地址：https://example.test/v1/models",
      canSave: false, canSaveAndFetch: false, canFetchSaved: true, canDiscard: false, savePayload: null,
    });
  });

  it.each(["https://example.test", "HTTPS://EXAMPLE.TEST:443/v1///", " https://example.test/ "])(
    "does not dirty an equivalent URL but permits discarding its textual edit: %s", (baseUrl) => {
      expect(deriveConnectionDraft(saved, { baseUrl, apiKey: "" })).toMatchObject({
        isEquivalentUrl: true, endpointChanged: false, requiresNewApiKey: false, dirty: false,
        canSave: false, canSaveAndFetch: false, canFetchSaved: true, canDiscard: true, savePayload: null,
        baseUrlHint: "规范化后与已保存地址一致：https://example.test/v1",
      });
    },
  );

  it("uses the endpoint hint when only surrounding whitespace changed", () => {
    expect(deriveConnectionDraft(saved, { baseUrl: ` ${saved.baseUrl} `, apiKey: "" })).toMatchObject({
      dirty: false, canDiscard: true, baseUrlHint: "模型目录请求地址：https://example.test/v1/models",
    });
  });

  it("normalizes an older saved URL before comparing the draft", () => {
    expect(deriveConnectionDraft(status({ ...saved, baseUrl: "HTTPS://EXAMPLE.TEST:443/" }), {
      baseUrl: "https://example.test/v1", apiKey: "",
    })).toMatchObject({ isEquivalentUrl: true, endpointChanged: false, dirty: false, canFetchSaved: true });
  });

  it("permits key rotation at an equivalent endpoint", () => {
    expect(deriveConnectionDraft(saved, { baseUrl: "HTTPS://EXAMPLE.TEST:443/", apiKey: " rotated-key " })).toMatchObject({
      isEquivalentUrl: true, endpointChanged: false, dirty: true, requiresNewApiKey: false,
      canSave: true, canSaveAndFetch: true, canFetchSaved: false, canDiscard: true,
      savePayload: { revision: saved.revision, baseUrl: "HTTPS://EXAMPLE.TEST:443/", apiKey: "rotated-key" },
    });
  });

  it.each([
    "https://other.test/v1", "http://example.test/v1", "https://example.test:8443/v1", "https://example.test/proxy/v1",
  ])("requires a newly typed key for every endpoint change: %s", (baseUrl) => {
    expect(deriveConnectionDraft(saved, { baseUrl, apiKey: "" })).toMatchObject({
      endpointChanged: true, isEquivalentUrl: false, dirty: true, requiresNewApiKey: true,
      apiKeyPlaceholder: "更换地址后须重新填写 API Key",
      apiKeyHint: "地址已变更；旧密钥不会发送到新地址，请重新输入。",
      canSave: false, canSaveAndFetch: false, canFetchSaved: false, savePayload: null,
    });
    expect(deriveConnectionDraft(saved, { baseUrl, apiKey: "new-key" })).toMatchObject({
      canSave: true, canSaveAndFetch: true, canFetchSaved: false,
      savePayload: { revision: saved.revision, baseUrl, apiKey: "new-key" },
    });
  });

  it("restores saved-fetch eligibility when an address edit is reverted", () => {
    deriveConnectionDraft(saved, { baseUrl: "https://other.test", apiKey: "" });
    expect(deriveConnectionDraft(saved, { baseUrl: saved.baseUrl, apiKey: "" })).toMatchObject({
      dirty: false, endpointChanged: false, requiresNewApiKey: false, canFetchSaved: true,
    });
  });

  it("does not allow fetching when the saved key is missing", () => {
    const missingKey = status({ ...saved, hasApiKey: false });
    expect(deriveConnectionDraft(missingKey, { baseUrl: saved.baseUrl, apiKey: "" })).toMatchObject({
      dirty: false, requiresNewApiKey: true, canSave: false, canFetchSaved: false,
    });
    expect(deriveConnectionDraft(missingKey, { baseUrl: saved.baseUrl, apiKey: "key" }).canSave).toBe(true);
  });

  it("omits apiKey from the payload when an existing key can be retained", () => {
    expect(deriveConnectionDraft(status({ hasApiKey: true }), { baseUrl: "https://example.test", apiKey: "" }).savePayload)
      .toEqual({ revision: "revision-1", baseUrl: "https://example.test" });
  });

  it.each(["not-a-url", "https://example.test/models", ""])("blocks invalid address edits: %j", (baseUrl) => {
    expect(deriveConnectionDraft(saved, { baseUrl, apiKey: "new-key" })).toMatchObject({
      endpointChanged: true, dirty: true, requiresNewApiKey: true, baseUrlError: inspectBaseUrl(baseUrl).error,
      canSave: false, canSaveAndFetch: false, canFetchSaved: false, savePayload: null,
    });
  });

  it("handles an invalid saved address without throwing or marking an unchanged endpoint as changed", () => {
    const invalidSaved = status({ ...saved, baseUrl: "not-a-url" });
    expect(deriveConnectionDraft(invalidSaved, { baseUrl: "not-a-url", apiKey: "" })).toMatchObject({
      endpointChanged: false, isEquivalentUrl: false, dirty: true, canDiscard: false,
      baseUrlError: INVALID_URL, canSave: false, canFetchSaved: false,
    });
    expect(deriveConnectionDraft(invalidSaved, { baseUrl: saved.baseUrl, apiKey: "" })).toMatchObject({
      endpointChanged: true, requiresNewApiKey: true, canSave: false,
    });
  });

  it.each([
    [" ", "API Key 不能为空白字符。"],
    ["\t", "API Key 不能为空白字符。"],
    ["\n", "API Key 不能包含换行或空字符。"],
    ["key\n", "API Key 不能包含换行或空字符。"],
    ["\nkey", "API Key 不能包含换行或空字符。"],
    ["key\r", "API Key 不能包含换行或空字符。"],
    ["\u0000key", "API Key 不能包含换行或空字符。"],
    ["key\u0000", "API Key 不能包含换行或空字符。"],
    ["\rkey", "API Key 不能包含换行或空字符。"],
    ["key\u0000value", "API Key 不能包含换行或空字符。"],
    ["a".repeat(8193), "API Key 不能超过 8192 个字符。"],
  ])("reports invalid key input without producing a save payload: %j", (apiKey, apiKeyError) => {
    expect(deriveConnectionDraft(saved, { baseUrl: saved.baseUrl, apiKey })).toMatchObject({
      apiKeyError, canSave: false, canSaveAndFetch: false, canDiscard: true, savePayload: null,
    });
    if (apiKeyError !== "API Key 不能为空白字符。") {
      const parsed = apiKeyInputSchema.safeParse(apiKey);
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.message).toBe(apiKeyError);
    }
  });

  it("accepts the maximum trimmed key length", () => {
    const apiKey = "a".repeat(8192);
    expect(deriveConnectionDraft(saved, { baseUrl: saved.baseUrl, apiKey: ` ${apiKey} ` })).toMatchObject({
      apiKeyError: null, canSave: true, savePayload: { apiKey },
    });
  });

  it("treats whitespace-only keys as discardable but not a connection change", () => {
    expect(deriveConnectionDraft(saved, { baseUrl: saved.baseUrl, apiKey: " " })).toMatchObject({
      dirty: false, hasTypedApiKey: false, canDiscard: true, canFetchSaved: true,
    });
    expect(deriveConnectionDraft(status(), { baseUrl: " ", apiKey: " " })).toMatchObject({
      dirty: false, canDiscard: true, baseUrlError: null, canFetchSaved: false,
    });
  });

  it("does not mutate status or the input draft", () => {
    const original = Object.freeze({ ...saved, models: [...saved.models] });
    const draft = Object.freeze({ baseUrl: " https://other.test ", apiKey: " key " });
    deriveConnectionDraft(original, draft);
    expect(original).toEqual(saved);
    expect(draft).toEqual({ baseUrl: " https://other.test ", apiKey: " key " });
  });
});

describe("classifyOperationError", () => {
  it.each([null, undefined, false, 0, NaN, "", new Error("")])("returns null for an absent error: %j", (error) => {
    expect(classifyOperationError(error)).toBeNull();
  });

  const codes: [ErrorCode, ErrorKind][] = [
    ["REVISION_CONFLICT", "conflict"],
    ["INVALID_BASE_URL", "baseUrl"],
    ["INVALID_API_KEY", "apiKey"],
    ["API_KEY_REQUIRED_FOR_NEW_URL", "apiKey"],
    ["UNCONFIGURED_CREDENTIALS", "general"],
    ["PROVIDER_CONFLICT", "general"],
    ["CONFIG_FAILED", "general"],
    ["STORAGE_FAILED", "general"],
    ["INVALID_AUTO_SYNC", "general"],
  ];

  it.each(codes)("decodes local and serialized operation errors: %s", (code, kind) => {
    const message = "更换 BASE_URL 时请重新填写 API Key。";
    const error = new OperationError(code, message);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("OperationError");
    expect(error.code).toBe(code);
    expect(error.userMessage).toBe(message);
    expect(error.message).toBe(`[codex-direct:${code}] ${message}`);
    const expected = { code, kind, message };
    expect(classifyOperationError(error)).toEqual(expected);
    expect(classifyOperationError(error.message)).toEqual(expected);
    expect(classifyOperationError(new Error(error.message))).toEqual(expected);
    expect(classifyOperationError({ userMessage: error.message })).toEqual(expected);
  });

  it.each(["", " code=PLUGIN_ERROR"])("removes the DaemonRpcError host suffix%s", (suffix) => {
    const original = new OperationError("API_KEY_REQUIRED_FOR_NEW_URL", "更换 BASE_URL 时请重新填写 API Key。");
    const transported = new Error(`${original.message} requestType=plugin.rpc.invoke.request${suffix}`);
    transported.name = "DaemonRpcError";
    expect(classifyOperationError(transported)).toEqual({
      code: "API_KEY_REQUIRED_FOR_NEW_URL", kind: "apiKey", message: original.userMessage,
    });
    expect(classifyOperationError(Object.assign(transported, { userMessage: "" })))
      .toEqual({ code: original.code, kind: "apiKey", message: original.userMessage });
  });

  it("prefers userMessage over the host-decorated Error.message", () => {
    const message = "配置已更新，请重试。";
    const transported = Object.assign(new Error("host wrapper requestType=plugin.rpc.invoke.request"), {
      name: "DaemonRpcError", userMessage: new OperationError("REVISION_CONFLICT", message).message,
    });
    expect(classifyOperationError(transported)).toEqual({ code: "REVISION_CONFLICT", kind: "conflict", message });
    transported.userMessage = "BASE_URL 与 API Key 检查失败";
    expect(classifyOperationError(transported)).toEqual({ code: null, kind: "general", message: transported.userMessage });
  });

  it("only removes host suffixes on DaemonRpcError messages", () => {
    const message = "请求失败 requestType=plugin.rpc.invoke.request code=FAILED";
    expect(classifyOperationError(new Error(message))).toEqual({ code: null, kind: "general", message });
    expect(classifyOperationError(message)).toEqual({ code: null, kind: "general", message });
    expect(classifyOperationError(Object.assign(new Error(message), { name: "DaemonRpcError" })))
      .toEqual({ code: null, kind: "general", message: "请求失败" });
    expect(classifyOperationError(Object.assign(new Error(" requestType=plugin.rpc.invoke.request"), { name: "DaemonRpcError" })))
      .toBeNull();
  });

  it.each([
    "配置已在其他窗口更新", "配置已更新，请重试", "BASE_URL 不是有效地址。", "请填写 API 基础地址。",
    "请求 /models 失败", "认证失败，请检查 API Key。", "无法连接供应商", " ",
    "配置已更新，检查 BASE_URL 和 API Key", "API Key 或 BASE_URL 无效", "API Key 或 /models 无效",
    "[codex-direct:UNKNOWN] BASE_URL 无效", "[another-provider:INVALID_API_KEY] API Key 无效",
    "[codex-direct:invalid_api_key] API Key 无效", "wrapped [codex-direct:REVISION_CONFLICT] 配置已更新",
  ])("leaves unencoded and unrecognized messages general: %s", (message) => {
    expect(classifyOperationError(message)).toEqual({ code: null, kind: "general", message });
    expect(classifyOperationError(new Error(message))).toEqual({ code: null, kind: "general", message });
  });

  it("preserves multiline messages and falls back to the raw prefix for an empty encoded payload", () => {
    const message = "第一行\n第二行";
    expect(classifyOperationError(`[codex-direct:CONFIG_FAILED] ${message}`))
      .toEqual({ code: "CONFIG_FAILED", kind: "general", message });
    expect(classifyOperationError("[codex-direct:STORAGE_FAILED]"))
      .toEqual({ code: "STORAGE_FAILED", kind: "general", message: "[codex-direct:STORAGE_FAILED]" });
  });

  it.each([
    [{ revision: "r", baseUrl: "" }, "INVALID_BASE_URL", "baseUrl", "请填写 API 基础地址。"],
    [{ revision: "r", baseUrl: "https://example.test", apiKey: "\nkey" }, "INVALID_API_KEY", "apiKey", "API Key 不能包含换行或空字符。"],
  ])("maps schema issues by the first field path", (input, code, kind, message) => {
    const result = saveInputSchema.safeParse(input);
    expect(result.success).toBe(false);
    expect(classifyOperationError(result.error)).toEqual({ code, kind, message });
  });

  it("uses only the first Zod issue and handles general or absent issues", () => {
    const issues = new z.ZodError([
      { code: "custom", path: ["revision"], message: "配置已更新，检查 BASE_URL 和 API Key" },
      { code: "custom", path: ["baseUrl"], message: "invalid URL" },
    ]);
    expect(classifyOperationError(issues)).toEqual({ code: null, kind: "general", message: issues.issues[0]!.message });
    const empty = new z.ZodError([]);
    expect(classifyOperationError(empty)).toEqual({ code: null, kind: "general", message: empty.message });
    const root = new z.ZodError([{ code: "custom", path: [], message: "API Key" }]);
    expect(classifyOperationError(root)).toEqual({ code: null, kind: "general", message: "API Key" });
  });

  it("stringifies other thrown values and ignores non-string userMessage properties", () => {
    expect(classifyOperationError(42)).toEqual({ code: null, kind: "general", message: "42" });
    expect(classifyOperationError({ message: "API Key" })).toEqual({ code: null, kind: "general", message: "[object Object]" });
    expect(classifyOperationError({ userMessage: 42 })).toEqual({ code: null, kind: "general", message: "[object Object]" });
    expect(classifyOperationError({ toString: () => "BASE_URL 无效" })).toEqual({ code: null, kind: "general", message: "BASE_URL 无效" });
    expect(classifyOperationError({ toString: () => "" })).toBeNull();
  });
});

describe("filterModelCatalog", () => {
  const models: readonly Model[] = Object.freeze([
    Object.freeze({ id: "provider/Model-B", label: "Fast Reasoner" }),
    Object.freeze({ id: "model-a", label: "Small Model" }),
    Object.freeze({ id: "OTHER", label: "FAST model" }),
    Object.freeze({ id: "last-model", label: "Last" }),
  ]);

  it("preserves source ordering and uses its first model as the default", () => {
    expect(filterModelCatalog(models, "  ", 2)).toEqual({
      query: "", totalCount: 4, matchedCount: 4, visibleModels: models.slice(0, 2), remainingCount: 2,
      defaultModelId: "provider/Model-B",
    });
    expect(filterModelCatalog(models, "", 2).visibleModels[0]).toBe(models[0]);
  });

  it.each([
    ["  MODEL  ", [0, 1, 2, 3]],
    ["  fast ", [0, 2]],
    ["PrOvIdEr/", [0]],
    ["small", [1]],
    ["other", [2]],
    ["missing", []],
  ])("matches either ID or label without case sensitivity: %j", (query, indices) => {
    expect(filterModelCatalog(models, query, 30)).toEqual({
      query: query.trim().toLowerCase(), totalCount: 4, matchedCount: indices.length,
      visibleModels: indices.map((index) => models[index]), remainingCount: 0, defaultModelId: "provider/Model-B",
    });
  });

  it("paginates matched models and retains the original default even when it is filtered out", () => {
    expect(filterModelCatalog(models, "model", 1)).toMatchObject({ matchedCount: 4, visibleModels: [models[0]], remainingCount: 3 });
    expect(filterModelCatalog(models, "model", 3)).toMatchObject({ matchedCount: 4, visibleModels: models.slice(0, 3), remainingCount: 1 });
    expect(filterModelCatalog(models, "model", 4).remainingCount).toBe(0);
    expect(filterModelCatalog(models, "small", 1)).toMatchObject({ visibleModels: [models[1]], defaultModelId: models[0]!.id });
    expect(filterModelCatalog(models, "fast", 1)).toMatchObject({ matchedCount: 2, visibleModels: [models[0]], remainingCount: 1 });
  });

  it.each([0, -5, 0.5, 1])("clamps a small limit to at least one item: %s", (limit) => {
    expect(filterModelCatalog(models, "", limit)).toMatchObject({ visibleModels: [models[0]], remainingCount: 3 });
  });

  it.each([2.9, 20, Infinity])("uses slice semantics for other limits: %s", (limit) => {
    expect(filterModelCatalog(models, "", limit).visibleModels).toEqual(models.slice(0, limit));
  });

  it("returns an empty catalog with no default when there are no models", () => {
    expect(filterModelCatalog([], " QUERY ", 0)).toEqual({
      query: "query", totalCount: 0, matchedCount: 0, visibleModels: [], remainingCount: 0, defaultModelId: null,
    });
  });
});

describe("auto-sync workflow helpers", () => {
  it("validates and formats daytime and cross-midnight active windows", () => {
    expect(validateActiveWindow({ enabled: false, startHour: 9, endHour: 9 })).toBeNull();
    expect(validateActiveWindow({ enabled: true, startHour: 9, endHour: 9 })).toContain("不能相同");
    expect(validateActiveWindow({ enabled: true, startHour: 20, endHour: 2 })).toBeNull();

    expect(formatActiveWindowRange({ enabled: false, startHour: 9, endHour: 23 })).toContain("全天");
    expect(formatActiveWindowRange({ enabled: true, startHour: 9, endHour: 23 })).toBe("09:00 – 23:00");
    expect(formatActiveWindowRange({ enabled: true, startHour: 20, endHour: 2 })).toBe("20:00 – 次日 02:00");
  });

  it("describes scheduler modes including outside_window, open_hook_only, and paused", () => {
    expect(describeSchedulerSummary(status({
      autoSync: { ...defaultAutoSyncConfig(), enabled: true, activeWindow: { enabled: true, startHour: 20, endHour: 2 } },
      sync: { ...defaultSyncStatus({ hostTimeZone: "Asia/Shanghai" }), schedulerMode: "outside_window", nextProbeAt: "2026-12-07T12:00:00.000Z" },
    }), () => "20:00")).toMatchObject({
      badge: "休眠中",
      label: "休眠中（时段外 · 20:00 – 次日 02:00）",
      tone: "neutral",
    });

    expect(describeSchedulerSummary(status({
      phase: "available",
      autoSync: { ...defaultAutoSyncConfig(), enabled: true, openStrategy: "hook_only" },
      sync: { ...defaultSyncStatus({ hostTimeZone: "Asia/Shanghai" }), schedulerMode: "open_hook_only" },
    }))).toMatchObject({
      badge: "仅 Hook 复查",
      tone: "success",
    });

    expect(describeSchedulerSummary(status({
      sync: { ...defaultSyncStatus({ hostTimeZone: "Asia/Shanghai" }), schedulerMode: "paused", pausedReason: "认证失败" },
    }))).toMatchObject({
      badge: "已暂停",
      tone: "danger",
    });
  });
});
