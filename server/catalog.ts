import { MAX_MODELS, modelIdSchema, type Model } from "../shared/contracts";
import { inspectBaseUrl } from "../shared/endpoint";
import { CHANNEL_HTTP_HEADERS } from "../shared/channel";

const MAXIMUM_RESPONSE_BYTES = 1024 * 1024;
const MIN_RETRY_AFTER_MS = 60_000;
const MAX_RETRY_AFTER_MS = 6 * 3_600_000;

export class CatalogError extends Error {}

export type ProbeResult =
  | { kind: "open"; models: Model[]; etag: string | null; lastModified: string | null }
  | { kind: "not_modified"; etag: string | null; lastModified: string | null }
  | { kind: "closed"; message: string }
  | { kind: "rate_limited"; message: string; retryAfterMs: number | null }
  | { kind: "auth_error"; statusCode: number; message: string }
  | { kind: "transient_error"; message: string; cancelled?: boolean };

export interface ProbeModelsOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  etag?: string | null;
  lastModified?: string | null;
  now?: () => number;
}

export function normalizeBaseUrl(input: string): string {
  const inspection = inspectBaseUrl(input);
  if (!inspection.valid || !inspection.normalizedBaseUrl) {
    throw new CatalogError(inspection.error ?? "BASE_URL 不是有效地址。");
  }
  return inspection.normalizedBaseUrl;
}

function sanitizeHeaderValue(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512 || /[\r\n\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

export function parseRetryAfterMs(header: string | null, nowMs = Date.now()): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  let deltaMs: number;
  if (/^\d+$/.test(trimmed)) {
    deltaMs = Number(trimmed) * 1000;
  } else {
    const parsedDate = Date.parse(trimmed);
    if (Number.isNaN(parsedDate)) return null;
    deltaMs = parsedDate - nowMs;
  }
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) return null;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(deltaMs)));
}

export function parseModels(payload: unknown): Model[] {
  const data = payload && typeof payload === "object" && "data" in payload ? payload.data : undefined;
  if (!Array.isArray(data) || data.length === 0 || data.length > MAX_MODELS) {
    throw new CatalogError(`供应商未返回有效模型列表，要求 data 为非空数组且不超过 ${MAX_MODELS} 项。`);
  }
  const ids = new Set<string>();
  for (const entry of data) {
    const id = entry && typeof entry === "object" && "id" in entry ? entry.id : undefined;
    const parsed = modelIdSchema.safeParse(id);
    if (!parsed.success) {
      throw new CatalogError("模型列表包含无效的模型 ID，未启用供应商。");
    }
    ids.add(parsed.data);
  }
  return [...ids].map((id) => ({ id, label: id }));
}

export async function probeModels(
  baseUrl: string,
  apiKey: string,
  options: ProbeModelsOptions = {},
): Promise<ProbeResult> {
  const normalizedUrl = normalizeBaseUrl(baseUrl);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, options.timeoutMs ?? 15_000);
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const signal = controller.signal;

  const ifNoneMatch = sanitizeHeaderValue(options.etag);
  const ifModifiedSince = sanitizeHeaderValue(options.lastModified);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
    ...CHANNEL_HTTP_HEADERS,
  };
  if (ifNoneMatch) headers["If-None-Match"] = ifNoneMatch;
  if (ifModifiedSince) headers["If-Modified-Since"] = ifModifiedSince;
  const sentConditional = Boolean(ifNoneMatch || ifModifiedSince);

  try {
    const response = await (options.fetch ?? fetch)(`${normalizedUrl}/models`, {
      method: "GET",
      headers,
      redirect: "error",
      signal,
    });

    if (response.status === 304) {
      await response.body?.cancel();
      if (!sentConditional) {
        return { kind: "transient_error", message: "获取模型失败（HTTP 304）。" };
      }
      return {
        kind: "not_modified",
        etag: sanitizeHeaderValue(response.headers.get("etag")) ?? ifNoneMatch,
        lastModified: sanitizeHeaderValue(response.headers.get("last-modified")) ?? ifModifiedSince,
      };
    }

    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        return { kind: "auth_error", statusCode: response.status, message: `认证失败（HTTP ${response.status}），请检查 API Key。` };
      }
      if (response.status === 404) {
        return { kind: "auth_error", statusCode: 404, message: "模型列表接口不存在（HTTP 404），请检查 BASE_URL。" };
      }
      if (response.status === 429) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"), (options.now ?? Date.now)());
        return {
          kind: "rate_limited",
          retryAfterMs,
          message: "供应商请求受限（HTTP 429），请稍后重试。",
        };
      }
      return { kind: "transient_error", message: `获取模型失败（HTTP ${response.status}）。` };
    }

    if (Number(response.headers.get("content-length")) > MAXIMUM_RESPONSE_BYTES) {
      await response.body?.cancel();
      return { kind: "transient_error", message: "模型列表响应过大，未启用供应商。" };
    }
    if (!response.body) {
      return { kind: "transient_error", message: "供应商返回了空响应。" };
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const result = await reader.read();
        if (result.done) break;
        size += result.value.byteLength;
        if (size > MAXIMUM_RESPONSE_BYTES) {
          await reader.cancel();
          return { kind: "transient_error", message: "模型列表响应过大，未启用供应商。" };
        }
        chunks.push(result.value);
      }
    } finally {
      reader.releaseLock();
    }

    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return { kind: "transient_error", message: "供应商未返回有效 JSON 模型列表。" };
    }

    const data = payload && typeof payload === "object" && "data" in payload ? payload.data : undefined;
    if (Array.isArray(data) && data.length === 0) {
      return { kind: "closed", message: "供应商当前未开放有效模型列表（返回空列表）。" };
    }

    try {
      const models = parseModels(payload);
      return {
        kind: "open",
        models,
        etag: sanitizeHeaderValue(response.headers.get("etag")),
        lastModified: sanitizeHeaderValue(response.headers.get("last-modified")),
      };
    } catch (error) {
      return {
        kind: "transient_error",
        message: error instanceof CatalogError ? error.message : "供应商未返回有效模型列表。",
      };
    }
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    if (signal.aborted) {
      return {
        kind: "transient_error",
        cancelled: Boolean(options.signal?.aborted),
        message: options.signal?.aborted ? "获取已取消，请重新获取模型。" : "获取模型超时，请稍后重试。",
      };
    }
    return {
      kind: "transient_error",
      message: "无法连接模型列表接口，请检查地址、网络和证书；接口重定向不会被跟随。",
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
  }
}

export async function fetchModels(
  baseUrl: string,
  apiKey: string,
  options: { fetch?: typeof fetch; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Model[]> {
  const result = await probeModels(baseUrl, apiKey, options);
  if (result.kind === "open") return result.models;
  throw new CatalogError(result.kind === "not_modified" ? "获取模型失败（HTTP 304）。" : result.message);
}
