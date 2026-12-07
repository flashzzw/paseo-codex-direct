import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalConnectionError, localConnectionTarget, withLocalPaseo } from "./connection";

describe("localConnectionTarget", () => {
  it.each([
    ["127.0.0.1:6767", "127.0.0.1:6767"],
    ["tcp://localhost:6767", "localhost:6767"],
    ["0.0.0.0:6767", "127.0.0.1:6767"],
    ["[::1]:6767", "[::1]:6767"],
    ["[::]:6767", "[::1]:6767"],
    ["unix:///tmp/paseo.sock", "unix:///tmp/paseo.sock"],
    ["/tmp/paseo.sock", "unix:///tmp/paseo.sock"],
    ["\\\\.\\pipe\\paseo-daemon", "\\\\.\\pipe\\paseo-daemon"],
    ["pipe://\\\\.\\pipe\\paseo-daemon", "pipe://\\\\.\\pipe\\paseo-daemon"],
  ])("accepts local target %s", (input, expected) => {
    expect(localConnectionTarget(input)).toBe(expected);
  });

  it.each([
    "",
    "example.com:6767",
    "192.168.1.10:6767",
    "tcp://10.0.0.2:6767",
    "user:pass@127.0.0.1:6767",
    "127.0.0.1:6767/path",
    "127.0.0.1:6767?token=1",
    "127.0.0.1",
    "\\\\.\\pipe\\",
    "\\\\server\\pipe\\paseo",
    "127.0.0.1:6767\n",
  ])("rejects non-local or malformed target %j", (input) => {
    expect(() => localConnectionTarget(input)).toThrow(LocalConnectionError);
  });
});

describe("withLocalPaseo", () => {
  it("redacts sensitive local credential errors when lock or credential is invalid", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-direct-conn-"));
    try {
      await writeFile(join(dir, "paseo.pid"), JSON.stringify({
        pid: process.pid,
        startedAt: "2026-12-06T00:00:00.000Z",
        listen: "127.0.0.1:6767",
        serverId: "srv-1",
      }));
      await writeFile(join(dir, "local-credential"), "secret-not-43-chars");
      await expect(withLocalPaseo(dir, async () => "ok")).rejects.toThrow("本地 Paseo 凭据格式无效");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
