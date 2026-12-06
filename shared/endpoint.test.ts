import { describe, expect, it, vi } from "vitest";
import { areEquivalentBaseUrls, inspectBaseUrl, normalizeSavedBaseUrl } from "./endpoint";

const INVALID_URL = "BASE_URL 不是有效地址。";
const UNSAFE_URL = "BASE_URL 必须是 HTTP(S) 地址，不能包含账号、查询参数或片段。";
const ENDPOINT_URL = "请填写 API 基础地址，例如 https://example.com/v1，不要包含 /models 或 /responses。";

describe("inspectBaseUrl", () => {
  it.each([
    ["https://example.test", "https://example.test/v1"],
    [" https://example.test/v1/ ", "https://example.test/v1"],
    ["https://example.test///", "https://example.test/v1"],
    ["https://example.test/v1///", "https://example.test/v1"],
    ["HTTPS://EXAMPLE.TEST:443/", "https://example.test/v1"],
    ["HTTP://LOCALHOST:80", "http://localhost/v1"],
    ["https://example.test:0443/v1", "https://example.test/v1"],
    ["http://localhost:00081", "http://localhost:81/v1"],
    ["http://localhost:00080", "http://localhost/v1"],
    ["http://localhost:443", "http://localhost:443/v1"],
    ["https://example.test:80", "https://example.test:80/v1"],
    ["https://api-2.example.test.:65535", "https://api-2.example.test.:65535/v1"],
    ["http://127.0.0.1:9090/v1///", "http://127.0.0.1:9090/v1"],
    ["http://0.0.0.0:1", "http://0.0.0.0:1/v1"],
    ["http://255.255.255.255", "http://255.255.255.255/v1"],
    ["http://[::1]:80", "http://[::1]/v1"],
    ["https://[2001:DB8::ABCD]:443/gateway///", "https://[2001:db8::abcd]/gateway/v1"],
    ["http://[::1]:8080/v1/", "http://[::1]:8080/v1"],
    ["https://[2001:0DB8:0000:0000:0000:0000:0000:0001]", "https://[2001:db8::1]/v1"],
    ["http://[0:0:0:0:0:0:0:0]", "http://[::]/v1"],
    ["http://[1:0:0:2:0:0:3:4]", "http://[1::2:0:0:3:4]/v1"],
    ["http://[1:0:0:2:0:0:0:4]", "http://[1:0:0:2::4]/v1"],
    ["http://[1:2:3:4:5:6:0:8]", "http://[1:2:3:4:5:6:0:8]/v1"],
    ["http://[1:2:3:4:5:6:0:0]", "http://[1:2:3:4:5:6::]/v1"],
    ["http://[::ffff:192.0.2.128]", "http://[::ffff:c000:280]/v1"],
    ["https://example.test/api/", "https://example.test/api/v1"],
    ["https://example.test/gateway/provider/v1///", "https://example.test/gateway/provider/v1"],
    ["https://example.test/API/V1", "https://example.test/API/V1/v1"],
    ["https://example.test/models/proxy", "https://example.test/models/proxy/v1"],
    ["https://example.test/MODELS", "https://example.test/MODELS/v1"],
    ["https://example.test/responses-proxy", "https://example.test/responses-proxy/v1"],
    ["https://example.test/api//gateway/%2F", "https://example.test/api//gateway/%2F/v1"],
    ["https://example.test/path@value", "https://example.test/path@value/v1"],
    ["https://example.test/@org/api", "https://example.test/@org/api/v1"],
    ["https://example.test/path@value/v1///", "https://example.test/path@value/v1"],
    ["https://example.test/%40org/%3F/%23", "https://example.test/%40org/%3F/%23/v1"],
  ])("normalizes %s", (raw, expected) => {
    expect(inspectBaseUrl(raw)).toEqual({
      raw, trimmed: raw.trim(), valid: true, normalizedBaseUrl: expected,
      modelsEndpoint: `${expected}/models`, error: null,
    });
    expect(inspectBaseUrl(expected).normalizedBaseUrl).toBe(expected);
  });

  it.each([
    ["", "请填写 API 基础地址。"],
    [" \t\n ", "请填写 API 基础地址。"],
    ["not-a-url", INVALID_URL],
    ["example.test/v1", INVALID_URL],
    ["//example.test/v1", INVALID_URL],
    ["https://", INVALID_URL],
    ["https:///", INVALID_URL],
    ["ftp://example.test", UNSAFE_URL],
    ["ws://example.test", UNSAFE_URL],
    ["mailto:me@example.test", UNSAFE_URL],
    ["https:example.test", UNSAFE_URL],
    ["HTTPS:/example.test", UNSAFE_URL],
    ["https://user:password@example.test", UNSAFE_URL],
    ["https://@example.test", UNSAFE_URL],
    ["https://user@example.test/path@value", UNSAFE_URL],
    ["https://example.test?key=secret", UNSAFE_URL],
    ["https://example.test#fragment", UNSAFE_URL],
    ["https://example.test?", UNSAFE_URL],
    ["https://example.test#", UNSAFE_URL],
    ["https://example.test/api?", UNSAFE_URL],
    ["https://example.test/api#", UNSAFE_URL],
    ["https://example.test/api?key=value", UNSAFE_URL],
    ["https://example.test/api#fragment", UNSAFE_URL],
    ["https://example.test/a b?", UNSAFE_URL],
    ["https://example.test/a b#", UNSAFE_URL],
    ["https://example.test/v1/models", ENDPOINT_URL],
    ["https://example.test/v1/responses///", ENDPOINT_URL],
    ["https://example.test/v1/chat/completions/", ENDPOINT_URL],
    ["https://example.test/models", ENDPOINT_URL],
    ["https://example.test:65536", INVALID_URL],
    ["https://example.test:-1", INVALID_URL],
    ["https://example.test:+443", INVALID_URL],
    ["https://example.test:4.43", INVALID_URL],
    ["https://example.test:port", INVALID_URL],
    ["https://example.test:443:80", INVALID_URL],
    ["https://:443", INVALID_URL],
    ["https://999.1.1.1", INVALID_URL],
    ["http://127.1", INVALID_URL],
    ["http://127.00.0.1", INVALID_URL],
    ["http://256.0.0.1", INVALID_URL],
    ["http://[::1", INVALID_URL],
    ["http://[]", INVALID_URL],
    ["http://::1", INVALID_URL],
    ["http://[:::1]", INVALID_URL],
    ["http://[1::2::3]", INVALID_URL],
    ["http://[1:2:3:4:5:6:7]", INVALID_URL],
    ["http://[1:2:3:4:5:6:7:8:9]", INVALID_URL],
    ["http://[1:2:3:4:5:6:7:8::]", INVALID_URL],
    ["http://[gggg::1]", INVALID_URL],
    ["http://[12345::1]", INVALID_URL],
    ["http://[fe80::1%25eth0]", INVALID_URL],
    ["http://[::ffff:256.1.1.1]", INVALID_URL],
    ["http://[192.0.2.1]", INVALID_URL],
  ])("rejects %s", (raw, error) => {
    expect(inspectBaseUrl(raw)).toEqual({
      raw, trimmed: raw.trim(), valid: false, normalizedBaseUrl: null, modelsEndpoint: null, error,
    });
  });

  it.each([
    "https://example.test/a b", "https://example.test/a\tb", "https://example.test/a\nb",
    "https://example.test/a\rb", "https://example.test/a\u0000b", "https://example.test/a\u001fb",
    "https://example.test/a\u007fb", "https://example.test/a\u00a0b", "https://example.test\\v1",
    "https://example.test:0", "https://example.test:", "https://-bad.test", "https://bad-.test",
    "https://a..test", "https://.", "https://a_b.test", "https://例子.test", `https://${"a".repeat(64)}.test`,
  ])("rejects whitespace, control characters, malformed ports and hosts: %j", (raw) => {
    expect(inspectBaseUrl(raw)).toMatchObject({ valid: false, error: INVALID_URL, normalizedBaseUrl: null, modelsEndpoint: null });
  });

  it("enforces ASCII domain length and label boundaries", () => {
    const maximumDomain = ["a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(61)].join(".");
    expect(maximumDomain.length).toBe(253);
    expect(inspectBaseUrl(`https://${maximumDomain}`).valid).toBe(true);
    expect(inspectBaseUrl(`https://${maximumDomain}.`).valid).toBe(true);
    expect(inspectBaseUrl(`https://${maximumDomain}d`)).toMatchObject({ valid: false, error: INVALID_URL });
    expect(inspectBaseUrl(`https://${"a".repeat(63)}.test`).valid).toBe(true);
    expect(inspectBaseUrl(`https://${"a".repeat(64)}.test`).valid).toBe(false);
  });

  it("checks trimmed length at the 2048-character boundary", () => {
    const prefix = "https://example.test/";
    const maximum = prefix + "a".repeat(2048 - prefix.length);
    expect(inspectBaseUrl(` ${maximum} `).valid).toBe(true);
    expect(inspectBaseUrl(`${maximum}a`)).toMatchObject({
      valid: false, error: "API 基础地址不能超过 2048 个字符。", normalizedBaseUrl: null, modelsEndpoint: null,
    });
  });

  it.each([undefined, class {
    constructor() { throw new Error("URL is unavailable on this platform"); }
  }])("works without a functioning global URL constructor", (implementation) => {
    vi.stubGlobal("URL", implementation);
    try {
      expect(inspectBaseUrl("HTTPS://[::1]:443/proxy/").normalizedBaseUrl).toBe("https://[::1]/proxy/v1");
      expect(normalizeSavedBaseUrl("https://example.test/@org/api")).toBe("https://example.test/@org/api/v1");
      expect(areEquivalentBaseUrls("HTTP://127.0.0.1:080", "http://127.0.0.1/v1")).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("normalizeSavedBaseUrl", () => {
  it.each([
    ["", ""], [" \t\n ", ""],
    [" HTTPS://EXAMPLE.TEST:0443/// ", "https://example.test/v1"],
    [" https://example.test/path@value/v1 ", "https://example.test/path@value/v1"],
    [" not-a-url ", "not-a-url"],
    [" https://example.test? ", "https://example.test?"],
    [" https://example.test/models ", "https://example.test/models"],
  ])("normalizes or preserves the trimmed saved value: %j", (saved, expected) => {
    expect(normalizeSavedBaseUrl(saved)).toBe(expected);
  });
});

describe("areEquivalentBaseUrls", () => {
  it.each([
    [" HTTPS://EXAMPLE.TEST:0443/// ", "https://example.test/v1", true],
    ["http://localhost:00081", "http://localhost:81/v1/", true],
    ["https://[2001:0db8:0:0:0:0:0:1]", "https://[2001:db8::1]/v1", true],
    ["https://example.test/path@value", "https://example.test/path@value/v1", true],
    ["http://example.test", "https://example.test", false],
    ["https://example.test", "https://other.test", false],
    ["https://example.test", "https://example.test:8443", false],
    ["https://example.test", "https://example.test/api", false],
    ["https://example.test/API", "https://example.test/api", false],
    ["https://example.test/api//gateway", "https://example.test/api/gateway", false],
    ["https://example.test", "not-a-url", false],
    ["not-a-url", "not-a-url", false],
    ["https://example.test?", "https://example.test?", false],
    ["", "", false], [" \t", " ", false],
  ])("compares valid normalized endpoints: %j and %j", (left, right, expected) => {
    expect(areEquivalentBaseUrls(left, right)).toBe(expected);
    expect(areEquivalentBaseUrls(right, left)).toBe(expected);
  });
});
