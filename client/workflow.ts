import { z } from "zod";
import {
  apiKeyInputSchema,
  CLOSED_INTERVAL_OPTIONS,
  ERROR_CODE_KIND,
  errorCodeSchema,
  OperationError,
  type ActiveWindowConfig,
  type ClosedIntervalMinutes,
  type ErrorCode,
  type ErrorKind,
  type Model,
  type OpenStrategy,
  type SaveInput,
  type Status,
} from "../shared/contracts";
import { inspectBaseUrl, normalizeSavedBaseUrl, type BaseUrlInspection } from "../shared/endpoint";

export { inspectBaseUrl, type BaseUrlInspection } from "../shared/endpoint";

export type StatusTone = "neutral" | "success" | "warning" | "danger";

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

export interface SchedulerSummary {
  readonly label: string;
  readonly hint: string;
  readonly badge: string;
  readonly tone: StatusTone;
}

export const CLOSED_INTERVAL_SELECT_OPTIONS: readonly { label: string; value: `${ClosedIntervalMinutes}` }[] =
  CLOSED_INTERVAL_OPTIONS.map((minutes) => ({
    value: `${minutes}` as `${ClosedIntervalMinutes}`,
    label: minutes === 15 ? `每 ${minutes} 分钟（推荐）` : `每 ${minutes} 分钟`,
  }));

export const OPEN_STRATEGY_SELECT_OPTIONS: readonly { label: string; value: OpenStrategy }[] = [
  { value: "30m", label: "每 30 分钟复查" },
  { value: "60m", label: "每 60 分钟复查（推荐）" },
  { value: "120m", label: "每 120 分钟复查" },
  { value: "hook_only", label: "停止定时探测（仅 Hook / 手动复查）" },
];

export const HOUR_SELECT_OPTIONS: readonly { label: string; value: string }[] = Array.from(
  { length: 24 },
  (_, hour) => ({
    value: String(hour),
    label: formatHourLabel(hour),
  }),
);

export function formatHourLabel(hour: number): string {
  const clamped = Math.max(0, Math.min(23, Math.trunc(hour)));
  return `${String(clamped).padStart(2, "0")}:00`;
}

export function validateActiveWindow(activeWindow: ActiveWindowConfig): string | null {
  if (activeWindow.enabled && activeWindow.startHour === activeWindow.endHour) {
    return "探测时间段的开始时间与结束时间不能相同。";
  }
  return null;
}

export function formatActiveWindowRange(activeWindow: ActiveWindowConfig): string {
  if (!activeWindow.enabled) return "全天（不限制时间段）";
  if (activeWindow.startHour === activeWindow.endHour) return "无效时间段";
  const start = formatHourLabel(activeWindow.startHour);
  const end = formatHourLabel(activeWindow.endHour);
  return activeWindow.startHour < activeWindow.endHour ? `${start} – ${end}` : `${start} – 次日 ${end}`;
}

export function describeSchedulerSummary(
  status: Status,
  formatTime: (iso: string) => string = (iso) => iso,
): SchedulerSummary {
  const { sync, autoSync } = status;
  const nextText = sync.nextProbeAt ? formatTime(sync.nextProbeAt) : null;
  const tzNote = `宿主机时区：${sync.hostTimeZone}`;

  if (sync.syncing) {
    return {
      label: "正在执行模型目录探测…",
      hint: status.phase === "available"
        ? "采用无损探测，期间不影响当前已启用的模型入口。"
        : "正在向供应商请求 GET /models，不会发送任何推理消息。",
      badge: "探测中",
      tone: "warning",
    };
  }

  switch (sync.schedulerMode) {
    case "disabled":
      return {
        label: "定时自动探测未开启",
        hint: autoSync.hookSelfHeal
          ? "仅通过手动刷新及会话启动/失败时的低频 Hook 校验更新状态。"
          : "仅在点击「获取模型」或执行命令面板同步时请求供应商接口。",
        badge: "已关闭",
        tone: "neutral",
      };
    case "unconfigured":
      return {
        label: "自动探测待配置",
        hint: "请先保存 BASE_URL 与 API Key，随后将按设定策略低频探测。",
        badge: "待配置",
        tone: "neutral",
      };
    case "paused":
      return {
        label: "自动探测已熔断暂停",
        hint: "为避免持续请求无效地址或凭据，已暂停后台轮询；请更新配置或手动重试恢复。",
        badge: "已暂停",
        tone: "danger",
      };
    case "outside_window":
      return {
        label: `休眠中（时段外 · ${formatActiveWindowRange(autoSync.activeWindow)}）`,
        hint: nextText
          ? `时段外零请求；下次进入探测时段：${nextText}（${tzNote}）`
          : `时段外零请求（${tzNote}）。`,
        badge: "休眠中",
        tone: "neutral",
      };
    case "backing_off":
      return {
        label: `异常退避中（连续失败 ${sync.consecutiveFailures} 次）`,
        hint: nextText
          ? `遇到限流或临时异常，已指数退避；下次探测：${nextText}`
          : "遇到限流或临时异常，正在等待退避窗口结束。",
        badge: "退避中",
        tone: "warning",
      };
    case "open_hook_only":
      return {
        label: "已开放 · 定时探测已暂停",
        hint: autoSync.hookSelfHeal
          ? "当前模型目录可用；开放期间零后台轮询，仅在会话失败或手动操作时复查。"
          : "当前模型目录可用；开放期间零后台轮询，需手动同步以检查变更。",
        badge: "仅 Hook 复查",
        tone: "success",
      };
    case "watching_open": {
      const intervalLabel = autoSync.openStrategy === "30m"
        ? "30 分钟"
        : autoSync.openStrategy === "120m"
          ? "120 分钟"
          : "60 分钟";
      return {
        label: `已开放 · 低频维持（每 ${intervalLabel}）`,
        hint: nextText
          ? `使用条件请求检查变更，下次复查：${nextText}`
          : "开放后已自动放缓探测频率，仅在目录变化时更新配置。",
        badge: `每 ${intervalLabel}`,
        tone: "success",
      };
    }
    case "watching_closed":
    default:
      return {
        label: `等待站点开放（每 ${autoSync.closedIntervalMinutes} 分钟 ±15%）`,
        hint: nextText
          ? `仅请求 GET /models，下次探测：${nextText}${autoSync.activeWindow.enabled ? ` · 时段 ${formatActiveWindowRange(autoSync.activeWindow)}` : ""}`
          : "正在低频等待供应商开放模型列表。",
        badge: `每 ${autoSync.closedIntervalMinutes} 分钟`,
        tone: "warning",
      };
  }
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
