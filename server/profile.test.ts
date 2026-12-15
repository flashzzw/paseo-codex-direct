import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { CodexProfile } from "./profile";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "codex-direct-profile-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return { directory, profile: new CodexProfile(directory) };
}

it("writes a separate profile and Codex catalog from the effective models", async () => {
  const { directory, profile } = await fixture();
  await writeFile(join(directory, "config.toml"), 'model = "main"\n');
  await writeFile(join(directory, "qiandao.config.toml"), 'model = "signup"\n');
  await profile.write("https://supplier.example/v1", [{ id: "listing", label: "Listing" }, {
    id: "unlisted",
    label: "Preview",
    isDefault: true,
    thinkingOptions: [{ id: "high", label: "High", isDefault: true }],
  }]);
  expect(await readFile(join(directory, "config.toml"), "utf8")).toBe('model = "main"\n');
  expect(await readFile(join(directory, "qiandao.config.toml"), "utf8")).toBe('model = "signup"\n');
  const contents = await readFile(join(directory, "codex-direct.config.toml"), "utf8");
  expect(contents).toContain('model = "unlisted"');
  expect(contents).toContain('env_key = "CODEX_DIRECT_API_KEY"');
  expect(contents).toContain(`model_catalog_json = ${JSON.stringify(join(directory, "codex-direct.models.json"))}`);
  const catalog = JSON.parse(await readFile(join(directory, "codex-direct.models.json"), "utf8"));
  expect(catalog.models).toMatchObject([
    { slug: "listing", display_name: "Listing" },
    { slug: "unlisted", display_name: "Preview", default_reasoning_level: "high", supported_reasoning_levels: [{ effort: "high" }] },
  ]);
});

it("refuses to replace a user-owned profile", async () => {
  const { directory, profile } = await fixture();
  const profilePath = join(directory, "codex-direct.config.toml");
  await writeFile(profilePath, 'model = "custom"\n');
  await expect(profile.write("https://supplier.example/v1", [{ id: "listing", label: "Listing" }])).rejects.toThrow("已存在且由用户管理");
  expect(await readFile(profilePath, "utf8")).toBe('model = "custom"\n');
  await expect(readFile(join(directory, "codex-direct.models.json"))).rejects.toHaveProperty("code", "ENOENT");
});
