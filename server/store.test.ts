import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { defaultAutoSyncConfig, defaultSyncRuntime } from "../shared/contracts";
import { emptyState, FileStore } from "./store";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

describe("private persisted state", () => {
  it("survives restarts and restricts the credential file permissions", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-direct-test-"));
    directories.push(root);
    const path = join(root, "private", "state.json");
    const store = new FileStore(path);
    expect(await store.read()).toEqual(emptyState());
    const state = { ...emptyState(), revision: "saved", apiKey: "local-test-secret" };
    await store.write(state);
    expect(await new FileStore(path).read()).toEqual(state);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(state);
    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await stat(join(root, "private"))).mode & 0o777).toBe(0o700);
    }
  });

  it("upgrades a legacy state file without autoSync or syncRuntime fields", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-direct-test-"));
    directories.push(root);
    const path = join(root, "state.json");
    const legacy = {
      revision: "legacy-rev",
      baseUrl: "https://supplier.example/v1",
      apiKey: "legacy-secret",
      phase: "available",
      checkedAt: "2026-12-06T00:00:00.000Z",
      error: null,
      models: [{ id: "gpt-5", label: "gpt-5" }],
    };
    await writeFile(path, JSON.stringify(legacy));
    expect(await new FileStore(path).read()).toEqual({
      ...legacy,
      autoSync: defaultAutoSyncConfig(),
      syncRuntime: defaultSyncRuntime(),
    });
  });

  it("does not leak a malformed state document into an error", async () => {
    const root = await mkdtemp(join(tmpdir(), "codex-direct-test-"));
    directories.push(root);
    const path = join(root, "state.json");
    await writeFile(path, '{"apiKey":"never-display-this"');
    await expect(new FileStore(path).read()).rejects.toThrow("插件状态无法读取");
  });
});
