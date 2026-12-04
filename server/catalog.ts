import { URL } from "node:url";
import { MAX_MODELS, type Model } from "../shared/contracts";

export class CatalogError extends Error {}

export function normalizeBaseUrl(input: string): string {
  let parsed: URL;
  try {
    parsed = new URL(input.trim());
  } catch {
    throw new CatalogError("BASE_URL 不是有效地址。");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new CatalogError("BASE_URL 必须是 HTTP(S) 地址，不能包含账号、查询参数或片段。");
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  if (/\/(models|responses|chat\/completions)$/.test(pathname)) {
    throw new CatalogError("请填写 API 基础地址，例如 https://example.com/v1，不要包含 /models 或 /responses。");
  }
  parsed.pathname = pathname.endsWith("/v1") ? pathname : `${pathname}/v1`;
  return parsed.toString().replace(/\/$/, "");
}

export function parseModels(payload: unknown): Model[] {
  const data = payload && typeof payload === "object" && "data" in payload ? payload.data : undefined;
  if (!Array.isArray(data) || data.length === 0 || data.length > MAX_MODELS) {
    throw new CatalogError(`供应商未返回有效模型列表，要求 data 为非空数组且不超过 ${MAX_MODELS} 项。`);
  }
  const ids = new Set<string>();
  for (const entry of data) {
    const id = entry && typeof entry === "object" && "id" in entry ? entry.id : undefined;
    if (typeof id !== "string" || !id.trim() || id.length > 256 || /\s|[\u0000-\u001f\u007f]/.test(id)) {
      throw new CatalogError("模型列表包含无效的模型 ID，未启用供应商。");
    }
    ids.add(id);
  }
  return [...ids].map((id) => ({ id, label: id }));
}

export async function fetchModels(
  baseUrl: string,
  apiKey: string,
  options: { fetch?: typeof fetch; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Model[]> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, options.timeoutMs ?? 15_000);
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const signal = controller.signal;
  try {
    const response = await (options.fetch ?? fetch)(`${normalizeBaseUrl(baseUrl)}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) throw new CatalogError(`认证失败（HTTP ${response.status}），请检查 API Key。`);
      if (response.status === 404) throw new CatalogError("模型列表接口不存在（HTTP 404），请检查 BASE_URL。");
      if (response.status === 429) throw new CatalogError("供应商请求受限（HTTP 429），请稍后手动重试。");
      throw new CatalogError(`获取模型失败（HTTP ${response.status}）。`);
    }
    const maximumBytes = 1024 * 1024;
    if (Number(response.headers.get("content-length")) > maximumBytes) {
      await response.body?.cancel();
      throw new CatalogError("模型列表响应过大，未启用供应商。");
    }
    if (!response.body) throw new CatalogError("供应商返回了空响应。");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const result = await reader.read();
        if (result.done) break;
        size += result.value.byteLength;
        if (size > maximumBytes) {
          await reader.cancel();
          throw new CatalogError("模型列表响应过大，未启用供应商。");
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
      throw new CatalogError("供应商未返回有效 JSON 模型列表。");
    }
    return parseModels(payload);
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    if (signal.aborted) throw new CatalogError(options.signal?.aborted ? "获取已取消，请重新获取模型。" : "获取模型超时，请稍后手动重试。");
    throw new CatalogError("无法连接模型列表接口，请检查地址、网络和证书；接口重定向不会被跟随。");
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
  }
}
