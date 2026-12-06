export interface BaseUrlInspection {
  readonly raw: string;
  readonly trimmed: string;
  readonly valid: boolean;
  readonly normalizedBaseUrl: string | null;
  readonly modelsEndpoint: string | null;
  readonly error: string | null;
}

const INVALID_URL = "BASE_URL 不是有效地址。";
const UNSAFE_URL = "BASE_URL 必须是 HTTP(S) 地址，不能包含账号、查询参数或片段。";

function isIpv4(host: string): boolean {
  const parts = host.split(".");
  return parts.length === 4 && parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

// Parse and canonicalize IPv6 without relying on the platform's URL polyfill.
function normalizeIpv6(input: string): string | null {
  let address = input.toLowerCase();
  if (address.includes(".")) {
    const separator = address.lastIndexOf(":");
    const tail = address.slice(separator + 1);
    if (!isIpv4(tail)) return null;
    const octets = tail.split(".").map(Number);
    const high = ((octets[0] ?? 0) * 256 + (octets[1] ?? 0)).toString(16);
    const low = ((octets[2] ?? 0) * 256 + (octets[3] ?? 0)).toString(16);
    address = `${address.slice(0, separator + 1)}${high}:${low}`;
  }
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const explicit = [...left, ...right];
  if (!explicit.every((part) => /^[0-9a-f]{1,4}$/.test(part))) return null;
  if (halves.length === 1 ? left.length !== 8 : explicit.length >= 8) return null;
  const parts = (halves.length === 1 ? left : [...left, ...Array<string>(8 - explicit.length).fill("0"), ...right])
    .map((part) => Number.parseInt(part, 16).toString(16));

  // RFC 5952: compress the first longest zero run, leaving single zeros explicit.
  let bestStart = -1;
  let bestLength = 1;
  for (let start = 0; start < parts.length;) {
    if (parts[start] !== "0") {
      start++;
      continue;
    }
    let end = start;
    while (parts[end] === "0") end++;
    if (end - start > bestLength) {
      bestStart = start;
      bestLength = end - start;
    }
    start = end;
  }
  return bestStart < 0
    ? parts.join(":")
    : `${parts.slice(0, bestStart).join(":")}::${parts.slice(bestStart + bestLength).join(":")}`;
}

function normalizeHost(host: string): string | null {
  if (host.startsWith("[")) {
    const address = normalizeIpv6(host.slice(1, -1));
    return address === null ? null : `[${address}]`;
  }
  if (/^[\d.]+$/.test(host)) return isIpv4(host) ? host : null;
  const domain = host.endsWith(".") ? host.slice(0, -1) : host;
  if (domain.length > 253 || !domain.split(".").every((label) =>
    /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) return null;
  return host.toLowerCase();
}

export function inspectBaseUrl(raw: string): BaseUrlInspection {
  const trimmed = raw.trim();
  const invalid = (error: string): BaseUrlInspection => ({
    raw, trimmed, valid: false, normalizedBaseUrl: null, modelsEndpoint: null, error,
  });
  if (!trimmed) return invalid("请填写 API 基础地址。");
  if (trimmed.length > 2048) return invalid("API 基础地址不能超过 2048 个字符。");
  if (/[?#]/.test(trimmed)) return invalid(UNSAFE_URL);
  if (/[\s\u0000-\u001f\u007f\\]/.test(trimmed)) return invalid(INVALID_URL);
  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(trimmed)?.[1]?.toLowerCase();
  if (scheme && !/^https?:\/\//i.test(trimmed)) return invalid(UNSAFE_URL);
  const parsed = /^(https?):\/\/([^/]+)(\/.*)?$/i.exec(trimmed);
  if (!parsed) return invalid(INVALID_URL);
  const protocol = parsed[1]!.toLowerCase();
  const authority = parsed[2]!;
  if (authority.includes("@")) return invalid(UNSAFE_URL);
  const hostAndPort = /^(\[[^\]]+\]|[^:\[\]]+)(?::(\d+))?$/.exec(authority);
  if (!hostAndPort) return invalid(INVALID_URL);
  const host = normalizeHost(hostAndPort[1]!);
  if (!host) return invalid(INVALID_URL);
  const port = hostAndPort[2] === undefined ? null : Number(hostAndPort[2]);
  if (port !== null && (port < 1 || port > 65535)) return invalid(INVALID_URL);
  const portSuffix = port === null || (protocol === "http" && port === 80) || (protocol === "https" && port === 443)
    ? "" : `:${port}`;
  const path = (parsed[3] ?? "").replace(/\/+$/, "");
  if (/\/(models|responses|chat\/completions)$/.test(path)) {
    return invalid("请填写 API 基础地址，例如 https://example.com/v1，不要包含 /models 或 /responses。");
  }
  const normalizedBaseUrl = `${protocol}://${host}${portSuffix}${path.endsWith("/v1") ? path : `${path}/v1`}`;
  return { raw, trimmed, valid: true, normalizedBaseUrl, modelsEndpoint: `${normalizedBaseUrl}/models`, error: null };
}

export function normalizeSavedBaseUrl(saved: string): string {
  if (!saved.trim()) return "";
  return inspectBaseUrl(saved).normalizedBaseUrl ?? saved.trim();
}

export function areEquivalentBaseUrls(left: string, right: string): boolean {
  const leftInspection = inspectBaseUrl(left);
  const rightInspection = inspectBaseUrl(right);
  return leftInspection.valid && rightInspection.valid
    && leftInspection.normalizedBaseUrl === rightInspection.normalizedBaseUrl;
}
