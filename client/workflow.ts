import { z } from "zod";
import {
  apiKeyInputSchema, ERROR_CODE_KIND, errorCodeSchema, OperationError,
  type ErrorCode, type ErrorKind, type Model, type SaveInput, type Status,
} from "../shared/contracts";
import { inspectBaseUrl, normalizeSavedBaseUrl, type BaseUrlInspection } from "../shared/endpoint";

export { inspectBaseUrl, type BaseUrlInspection } from "../shared/endpoint";

export interface ConnectionDraftState {
  readonly baseUrlInspection: BaseUrlInspection;
  readonly normalizedBaseUrl: string | null;
  readonly modelsEndpoint: string | null;
  readonly isEquivalentUrl: boolean;
  readonly endpointChanged: boolean;
  readonly hasTypedApiKey: boolean;
  readonly dirty: boolean;
  readonly requiresNewApiKey: boolean;
  readonly baseUrlError: string | null;
  readonly apiKeyError: string | null;
  readonly apiKeyPlaceholder: string;
  readonly apiKeyHint: string;
  readonly baseUrlHint: string;
  readonly canSave: boolean;
  readonly canSaveAndFetch: boolean;
  readonly canFetchSaved: boolean;
  readonly canDiscard: boolean;
  readonly savePayload: SaveInput | null;
}

export interface ClassifiedError {
  readonly code: ErrorCode | null;
  readonly kind: ErrorKind;
  readonly message: string;
}

export interface FilteredModelCatalog {
  readonly query: string;
  readonly totalCount: number;
  readonly matchedCount: number;
  readonly visibleModels: readonly Model[];
  readonly remainingCount: number;
  readonly defaultModelId: string | null;
}

export function deriveConnectionDraft(status: Status, draft: { baseUrl: string; apiKey: string }): ConnectionDraftState {
  const baseUrlInspection = inspectBaseUrl(draft.baseUrl);
  const { normalizedBaseUrl, modelsEndpoint } = baseUrlInspection;
  const savedNormalized = normalizeSavedBaseUrl(status.baseUrl);
  const isEquivalentUrl = Boolean(savedNormalized && baseUrlInspection.valid && normalizedBaseUrl === savedNormalized);
  const endpointChanged = Boolean(status.baseUrl) && (baseUrlInspection.valid
    ? normalizedBaseUrl !== savedNormalized : draft.baseUrl.trim() !== savedNormalized);
  const trimmedKey = draft.apiKey.trim();
  const hasTypedApiKey = trimmedKey.length > 0;
  const dirty = !status.baseUrl ? (draft.baseUrl.trim().length > 0 || hasTypedApiKey) : (!isEquivalentUrl || hasTypedApiKey);
  const canDiscard = draft.baseUrl !== status.baseUrl || draft.apiKey.length > 0;
  const requiresNewApiKey = !status.hasApiKey || endpointChanged;
  const baseUrlError = draft.baseUrl.trim() === ""
    ? (hasTypedApiKey ? "请填写 API 基础地址。" : null)
    : (baseUrlInspection.valid ? null : baseUrlInspection.error);

  let apiKeyError: string | null = null;
  if (draft.apiKey !== "") {
    if (trimmedKey === "") apiKeyError = "API Key 不能为空白字符。";
    // Validate the raw input so trimming cannot hide forbidden newlines.
    const result = apiKeyInputSchema.safeParse(draft.apiKey);
    if (!result.success) apiKeyError = result.error.issues[0]!.message;
  }
  const baseUrlHint = baseUrlInspection.valid
    ? (isEquivalentUrl && draft.baseUrl.trim() !== status.baseUrl
      ? `规范化后与已保存地址一致：${normalizedBaseUrl}`
      : `模型目录请求地址：${modelsEndpoint}`)
    : "不含 /models 或 /responses；省略 /v1 时会自动补齐。";
  const [apiKeyPlaceholder, apiKeyHint] = endpointChanged && status.hasApiKey
    ? ["更换地址后须重新填写 API Key", "地址已变更；旧密钥不会发送到新地址，请重新输入。"]
    : status.hasApiKey
      ? ["密钥已保存；留空保持不变", "已保存的密钥不会回显；仅在轮换密钥或更换地址时填写。"]
      : ["输入供应商 API Key", "密钥仅保存在此主机本地（0600 权限），不会回显到客户端。"];
  const inputsValid = baseUrlInspection.valid && !apiKeyError && (hasTypedApiKey || (!requiresNewApiKey && status.hasApiKey));
  const canSave = dirty && inputsValid;
  return {
    baseUrlInspection, normalizedBaseUrl, modelsEndpoint, isEquivalentUrl, endpointChanged,
    hasTypedApiKey, dirty, requiresNewApiKey, baseUrlError, apiKeyError,
    apiKeyPlaceholder: apiKeyPlaceholder!, apiKeyHint: apiKeyHint!, baseUrlHint,
    canSave, canSaveAndFetch: dirty && inputsValid,
    canFetchSaved: !dirty && Boolean(status.baseUrl) && status.hasApiKey && baseUrlInspection.valid,
    canDiscard,
    savePayload: canSave ? {
      revision: status.revision,
      baseUrl: draft.baseUrl.trim(),
      ...(hasTypedApiKey ? { apiKey: trimmedKey } : {}),
    } : null,
  };
}

export function classifyOperationError(error: unknown): ClassifiedError | null {
  if (!error) return null;
  if (error instanceof OperationError) {
    return { code: error.code, kind: ERROR_CODE_KIND[error.code], message: error.userMessage };
  }
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    const code = issue?.path[0] === "baseUrl" ? "INVALID_BASE_URL"
      : issue?.path[0] === "apiKey" ? "INVALID_API_KEY" : null;
    return {
      code, kind: code ? ERROR_CODE_KIND[code] : "general",
      message: code ? issue!.message : issue?.message || error.message,
    };
  }

  let raw: string;
  if (typeof error === "object" && "userMessage" in error
    && typeof error.userMessage === "string" && error.userMessage !== "") {
    raw = error.userMessage;
  } else if (error instanceof Error) {
    raw = error.name === "DaemonRpcError"
      ? error.message.replace(/ requestType=\S+(?: code=\S+)?$/, "") : error.message;
  } else {
    raw = typeof error === "string" ? error : String(error);
  }
  if (!raw) return null;
  const match = /^\[codex-direct:([A-Z_]+)\]\s*([\s\S]*)$/.exec(raw);
  if (match) {
    const code = errorCodeSchema.safeParse(match[1]);
    if (code.success) {
      return { code: code.data, kind: ERROR_CODE_KIND[code.data], message: match[2] || raw };
    }
  }
  return { code: null, kind: "general", message: raw };
}

export function filterModelCatalog(models: readonly Model[], query: string, limit: number): FilteredModelCatalog {
  const normalizedQuery = query.trim().toLowerCase();
  const safeLimit = Math.max(1, limit);
  const matched = models.filter((model) => model.id.toLowerCase().includes(normalizedQuery)
    || model.label.toLowerCase().includes(normalizedQuery));
  const visibleModels = matched.slice(0, safeLimit);
  return {
    query: normalizedQuery,
    totalCount: models.length,
    matchedCount: matched.length,
    visibleModels,
    remainingCount: Math.max(0, matched.length - visibleModels.length),
    defaultModelId: models[0]?.id ?? null,
  };
}
