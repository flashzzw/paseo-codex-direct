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
    { slug: "unlisted", display_name: "Preview", default_reasoning_level: "high", supported_reasoning_levels: [{ effort: "high" }] },
    { slug: "listing", display_name: "Listing" },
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

it("keeps the selected default first in Codex's ascending priority order", async () => {
  const { directory, profile } = await fixture();
  await profile.write("https://supplier.example/v1", [
    { id: "listed", label: "Listed" },
    { id: "selected", label: "Selected", isDefault: true },
    { id: "last", label: "Last" },
  ]);
  const catalog = JSON.parse(await readFile(join(directory, "codex-direct.models.json"), "utf8"));
  expect(catalog.models.toSorted((a: { priority: number }, b: { priority: number }) => a.priority - b.priority)
    .map((model: { slug: string }) => model.slug)).toEqual(["selected", "listed", "last"]);
});

it("overrides the complete channel without modifying the main config", async () => {
  const { directory, profile } = await fixture();
  const main = 'web_search = "disabled"\n[features]\nhooks = true\n';
  await writeFile(join(directory, "config.toml"), main);
  await profile.write("https://supplier.example/v1", [{ id: "gpt-6.1-sol", label: "Sol" }]);
  const contents = await readFile(join(directory, "codex-direct.config.toml"), "utf8");
  for (const setting of [
    'model_provider = "OpenAI"', 'review_model = "gpt-6.1-sol"', 'web_search = "live"',
    "sandbox_workspace_write.network_access = true",
    "features.api_key_model_discovery = true", "features.image_generation = true", "features.goals = true",
    "agents.max_concurrent_threads_per_session = 1",
    'model_catalog_url = "https://supplier.example/v1/models"',
    'x-openai-actor-authorization = "local-image-extension"', "requires_openai_auth = false",
  ]) expect(contents).toContain(setting);
  expect(profile.launchArgs("https://supplier.example/v1")).toContain('web_search="live"');
  expect(await readFile(join(directory, "config.toml"), "utf8")).toBe(main);
});

it("preserves exact-model Codex instructions while applying imported capabilities", async () => {
  const { directory, profile } = await fixture();
  await writeFile(join(directory, "models_cache.json"), JSON.stringify({ models: [
    { slug: "known", base_instructions: "Model-specific instructions", context_window: 1000, max_context_window: 900000,
      input_modalities: ["text", "image"], support_verbosity: true },
    { slug: "other", base_instructions: "Unrelated instructions" },
  ] }));
  await profile.write("https://supplier.example/v1", [
    { id: "known", label: "Known", metadata: { contextLimit: 200000, inputLimit: 180000, modalitiesInput: ["text"] } },
  ]);
  const catalog = JSON.parse(await readFile(join(directory, "codex-direct.models.json"), "utf8"));
  expect(catalog.models[0]).toMatchObject({
    base_instructions: "Model-specific instructions", support_verbosity: true,
    context_window: 180000, max_context_window: 200000, input_modalities: ["text"],
  });
});

it("preserves native instruction templates and descriptions without injecting fallback instructions", async () => {
  const { directory, profile } = await fixture();
  const modelMessages = { instructions_template: "Native template {{ personality }}", instructions_variables: {} };
  await writeFile(join(directory, "models_cache.json"), JSON.stringify({
    models: [{ slug: "known", model_messages: modelMessages, description: "Native description" }],
  }));
  await profile.write("https://supplier.example/v1", [{ id: "known", label: "Known" }, { id: "unknown", label: "Unknown" }]);
  const { models } = JSON.parse(await readFile(join(directory, "codex-direct.models.json"), "utf8"));
  expect(models[0]).toMatchObject({ model_messages: modelMessages, description: "Native description" });
  expect(models[0]).not.toHaveProperty("base_instructions");
  expect(models[1].base_instructions).toBe("You are a coding assistant.");
});
