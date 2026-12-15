import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_MODELS } from "../shared/contracts";
import { inspectBaseUrl } from "../shared/endpoint";
import { CatalogError, fetchModels, normalizeBaseUrl, parseModels, parseRetryAfterMs, probeModels } from "./catalog";

const servers: Server[] = [];

async function serve(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }));
});

describe("normalizeBaseUrl", () => {
  it.each([
    ["https://example.test", "https://example.test/v1"],
    [" https://example.test/v1/ ", "https://example.test/v1"],
    ["https://example.test/api/", "https://example.test/api/v1"],
    ["http://127.0.0.1:9090/v1///", "http://127.0.0.1:9090/v1"],
    ["https://example.test/path@value", "https://example.test/path@value/v1"],
    ["https://example.test/@org/api/", "https://example.test/@org/api/v1"],
    ["HTTPS://EXAMPLE.TEST:443/", "https://example.test/v1"],
    ["https://[2001:DB8::1]:443/gateway///", "https://[2001:db8::1]/gateway/v1"],
  ])("normalizes %s without duplicating the API version", (input, expected) => {
    expect(inspectBaseUrl(input)).toMatchObject({ valid: true, normalizedBaseUrl: expected });
    expect(normalizeBaseUrl(input)).toBe(expected);
  });

  it.each([
    "", "not-a-url", "ftp://example.test", "https://user:password@example.test",
    "https://example.test?key=secret", "https://example.test#fragment",
    "https://example.test/v1/models", "https://example.test/v1/responses/",
    "https://example.test/v1/chat/completions", "https://example.test?", "https://example.test#",
    "https://example.test/path with spaces", "https://@example.test/path@value", "https://[1::2::3]",
  ])("rejects an invalid or non-base address: %s", (input) => {
    const inspection = inspectBaseUrl(input);
    expect(inspection).toMatchObject({ valid: false, normalizedBaseUrl: null });
    expect(() => normalizeBaseUrl(input)).toThrow(new CatalogError(inspection.error!));
    expect(() => normalizeBaseUrl(input)).toThrow(CatalogError);
  });
});

describe("parseModels", () => {
  it("preserves model IDs and source order while removing duplicates", () => {
    expect(parseModels({ data: [{ id: "provider/model-b" }, { id: "model-a" }, { id: "provider/model-b" }] }))
      .toEqual([{ id: "provider/model-b", label: "provider/model-b" }, { id: "model-a", label: "model-a" }]);
  });

  it.each([null, "models", [], {}, { data: null }, { data: {} }, { data: [] }])(
    "rejects payloads without a nonempty model list: %j",
    (payload) => expect(() => parseModels(payload)).toThrow(CatalogError),
  );

  it.each([undefined, null, 123, "", "   ", "model name", "model\nname", "model\u0000name", "model\u007fname", "x".repeat(257)])(
    "rejects an invalid ID instead of enabling a partial catalog: %j",
    (id) => expect(() => parseModels({ data: [{ id: "valid-model" }, { id }] })).toThrow(/无效的模型 ID/),
  );

  it("rejects entries without an ID", () => {
    expect(() => parseModels({ data: [{ label: "missing ID" }] })).toThrow(CatalogError);
  });

  it("rejects a catalog beyond the model limit", () => {
    expect(() => parseModels({ data: Array.from({ length: MAX_MODELS + 1 }, (_, index) => ({ id: `model-${index}` })) }))
      .toThrow(CatalogError);
  });
});

describe("parseRetryAfterMs", () => {
  it("parses delta seconds and HTTP dates with bounds", () => {
    const now = Date.UTC(2026, 11, 6, 12, 0, 0);
    expect(parseRetryAfterMs("120", now)).toBe(120_000);
    expect(parseRetryAfterMs("5", now)).toBe(60_000);
    expect(parseRetryAfterMs("999999", now)).toBe(6 * 3_600_000);
    expect(parseRetryAfterMs("Sun, 06 Dec 2026 12:10:00 GMT", now)).toBe(600_000);
    expect(parseRetryAfterMs("Sun, 06 Dec 2026 11:00:00 GMT", now)).toBeNull();
    expect(parseRetryAfterMs("invalid", now)).toBeNull();
    expect(parseRetryAfterMs(null, now)).toBeNull();
  });
});

describe("probeModels", () => {
  it("classifies open, conditional 304, closed empty array, 429 Retry-After, 401/403/404, and 5xx", async () => {
    const seenHeaders: Array<{ inm?: string; ims?: string }> = [];
    let mode = "open";
    const baseUrl = await serve((request, response) => {
      seenHeaders.push({
        inm: typeof request.headers["if-none-match"] === "string" ? request.headers["if-none-match"] : undefined,
        ims: typeof request.headers["if-modified-since"] === "string" ? request.headers["if-modified-since"] : undefined,
      });
      if (mode === "open") {
        response.writeHead(200, {
          "Content-Type": "application/json",
          ETag: '"v1"',
          "Last-Modified": "Sun, 06 Dec 2026 10:00:00 GMT",
        });
        response.end(JSON.stringify({ data: [{ id: "gpt-5" }] }));
      } else if (mode === "304") {
        response.writeHead(304, { ETag: '"v1"' });
        response.end();
      } else if (mode === "closed") {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ data: [] }));
      } else if (mode === "429") {
        response.writeHead(429, { "Retry-After": "900" });
        response.end("slow down");
      } else if (mode === "401") {
        response.writeHead(401);
        response.end("unauthorized");
      } else if (mode === "503") {
        response.writeHead(503);
        response.end("unavailable");
      }
    });

    const open = await probeModels(baseUrl, "token");
    expect(open).toEqual({
      kind: "open",
      models: [{ id: "gpt-5", label: "gpt-5" }],
      etag: '"v1"',
      lastModified: "Sun, 06 Dec 2026 10:00:00 GMT",
    });

    mode = "304";
    const notModified = await probeModels(baseUrl, "token", { etag: '"v1"', lastModified: "Sun, 06 Dec 2026 10:00:00 GMT" });
    expect(notModified).toEqual({
      kind: "not_modified",
      etag: '"v1"',
      lastModified: "Sun, 06 Dec 2026 10:00:00 GMT",
    });
    expect(seenHeaders[1]).toEqual({ inm: '"v1"', ims: "Sun, 06 Dec 2026 10:00:00 GMT" });

    // Unsolicited 304 without conditional request headers is treated as transient error.
    await expect(probeModels(baseUrl, "token")).resolves.toMatchObject({ kind: "transient_error" });

    mode = "closed";
    await expect(probeModels(baseUrl, "token")).resolves.toMatchObject({ kind: "closed" });

    mode = "429";
    await expect(probeModels(baseUrl, "token")).resolves.toMatchObject({ kind: "rate_limited", retryAfterMs: 900_000 });

    mode = "401";
    await expect(probeModels(baseUrl, "token")).resolves.toMatchObject({ kind: "auth_error", statusCode: 401 });

    mode = "503";
    await expect(probeModels(baseUrl, "token")).resolves.toMatchObject({ kind: "transient_error" });
  });
});

describe("fetchModels", () => {
  it("uses the provider's GET /v1/models endpoint with bearer authentication", async () => {
    const requests: Array<{ method?: string; path?: string; authorization?: string; accept?: string; actor?: string | string[] }> = [];
    const baseUrl = await serve((request, response) => {
      requests.push({
        method: request.method, path: request.url, authorization: request.headers.authorization,
        accept: request.headers.accept, actor: request.headers["x-openai-actor-authorization"],
      });
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ data: [{ id: "gpt-local" }, { id: "gpt-local" }, { id: "another-model" }] }));
    });

    await expect(fetchModels(`${baseUrl}/gateway/`, "local-test-key")).resolves.toEqual([
      { id: "gpt-local", label: "gpt-local" },
      { id: "another-model", label: "another-model" },
    ]);
    expect(requests).toEqual([{
      method: "GET", path: "/gateway/v1/models", authorization: "Bearer local-test-key", accept: "application/json",
      actor: "local-image-extension",
    }]);
  });

  it.each([401, 403, 404, 429, 500])("reports HTTP %i without exposing the response body or API key", async (status) => {
    const apiKey = "private-fixture-token";
    const baseUrl = await serve((_request, response) => {
      response.writeHead(status, { "Content-Type": "text/plain" });
      response.end(`Vendor returned sensitive data: ${apiKey}`);
    });

    const failure = await fetchModels(baseUrl, apiKey).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CatalogError);
    expect((failure as Error).message).toContain(`HTTP ${status}`);
    expect((failure as Error).message).not.toContain(apiKey);
    expect((failure as Error).message).not.toContain("Vendor returned");
  });

  it.each([
    ["", /有效 JSON/],
    ["<html>not JSON</html>", /有效 JSON/],
    [JSON.stringify({ models: [{ id: "wrong-envelope" }] }), /有效模型列表/],
    [JSON.stringify({ data: [] }), /有效模型列表/],
    [JSON.stringify({ data: [{ id: "valid-model" }, { id: "invalid model" }] }), /无效的模型 ID/],
  ])("rejects invalid response data: %s", async (body, expected) => {
    const baseUrl = await serve((_request, response) => response.end(body));
    await expect(fetchModels(baseUrl, "local-test-key")).rejects.toThrow(expected);
  });

  it("rejects an empty HTTP 204 response", async () => {
    const baseUrl = await serve((_request, response) => {
      response.writeHead(204);
      response.end();
    });
    await expect(fetchModels(baseUrl, "local-test-key")).rejects.toThrow(/空响应/);
  });

  it("rejects an oversized declared response before consuming its body", async () => {
    const baseUrl = await serve((_request, response) => {
      response.writeHead(200, { "Content-Length": 1024 * 1024 + 1 });
      response.flushHeaders();
    });
    await expect(fetchModels(baseUrl, "local-test-key")).rejects.toThrow(/响应过大/);
  });

  it("enforces the response size limit for chunked bodies without Content-Length", async () => {
    const baseUrl = await serve((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write(Buffer.alloc(700_000, " "));
      response.end(Buffer.alloc(400_000, " "));
    });
    await expect(fetchModels(baseUrl, "local-test-key")).rejects.toThrow(/响应过大/);
  });

  it("times out when a provider never finishes its response", async () => {
    const baseUrl = await serve((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write('{"data":[');
    });
    await expect(fetchModels(baseUrl, "local-test-key", { timeoutMs: 100 })).rejects.toThrow(/超时/);
  });

  it("does not follow redirects or forward credentials to their destination", async () => {
    const destinationRequests: string[] = [];
    const destination = await serve((request, response) => {
      destinationRequests.push(request.headers.authorization ?? "no authorization");
      response.end(JSON.stringify({ data: [{ id: "redirect-model" }] }));
    });
    const baseUrl = await serve((_request, response) => {
      response.writeHead(302, { Location: `${destination}/v1/models` });
      response.end();
    });

    await expect(fetchModels(baseUrl, "local-test-key")).rejects.toThrow(/重定向不会被跟随/);
    expect(destinationRequests).toEqual([]);
  });

  it("cancels an in-flight request independently of its timeout", async () => {
    let requestArrived: () => void = () => {};
    const started = new Promise<void>((resolve) => { requestArrived = resolve; });
    const baseUrl = await serve((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write('{"data":[');
      requestArrived();
    });
    const controller = new AbortController();
    const assertion = expect(fetchModels(baseUrl, "local-test-key", { signal: controller.signal, timeoutMs: 2000 }))
      .rejects.toThrow(/已取消/);
    await started;
    controller.abort();
    await assertion;
  });

  it("does not contact a provider after cancellation has already occurred", async () => {
    let requestCount = 0;
    const baseUrl = await serve((_request, response) => {
      requestCount++;
      response.end(JSON.stringify({ data: [{ id: "unexpected" }] }));
    });
    const controller = new AbortController();
    controller.abort();

    await expect(fetchModels(baseUrl, "local-test-key", { signal: controller.signal })).rejects.toThrow(/已取消/);
    expect(requestCount).toBe(0);
  });
});
