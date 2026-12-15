import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { PROVIDER_ID } from "../shared/contracts";
import { CHANNEL_HTTP_HEADERS, CHANNEL_OVERRIDES, CODEX_PROVIDER_ID } from "../shared/channel";
import { modelMetadataSchema } from "../shared/model-metadata";
import { resolveDefaultModelId, type ProviderModelEntry } from "./catalog-merge";

export const PROFILE_API_KEY = "CODEX_DIRECT_API_KEY";
const PROFILE_MARKER = "# Managed by Paseo Codex Direct\n";
const CATALOG_OWNER = "paseo-codex-direct";
const effortSchema = z.object({ id: z.string().min(1), label: z.string(), isDefault: z.boolean().optional() });

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function replaceIfChanged(path: string, previous: string | undefined, contents: string): Promise<void> {
  if (previous === contents) return;
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

function catalogEntry(model: ProviderModelEntry, index: number, cached?: Record<string, unknown>) {
  const options = z.array(effortSchema).safeParse(model.thinkingOptions);
  const efforts = options.success ? options.data : [];
  const metadata = modelMetadataSchema.parse(model.metadata ?? {});
  const inputLimits = [metadata.contextLimit, metadata.inputLimit].filter((limit): limit is number => limit !== undefined);
  // Codex 0.174 supports text/image input modalities. Unknown modalities from
  // models.dev must not create an invalid Codex catalog.
  const modalities = metadata.modalitiesInput?.filter((mode) => mode === "text" || mode === "image");
  const hasInstructions = typeof cached?.base_instructions === "string"
    || (cached?.model_messages !== null && typeof cached?.model_messages === "object"
      && typeof (cached.model_messages as Record<string, unknown>).instructions_template === "string");
  return {
    shell_type: "unified_exec",
    support_verbosity: false,
    supports_reasoning_summary_parameter: false,
    truncation_policy: { mode: "tokens", limit: 10_000 },
    experimental_supported_tools: [],
    ...cached,
    // Codex requires one instruction field. Use a fallback only for models
    // without an exact native cache match; never replace native instructions.
    ...(!hasInstructions ? { base_instructions: "You are a coding assistant." } : {}),
    slug: model.id,
    display_name: model.label,
    ...(model.description !== undefined ? { description: model.description } : {}),
    ...(options.success ? {
      default_reasoning_level: efforts.find((effort) => effort.isDefault)?.id ?? efforts[0]?.id,
      supported_reasoning_levels: efforts.map(({ id, label }) => ({ effort: id, description: label })),
    } : cached ? {} : { supported_reasoning_levels: [] }),
    visibility: "list",
    supported_in_api: true,
    priority: index,
    ...(inputLimits.length ? {
      context_window: Math.min(...inputLimits),
      max_context_window: metadata.contextLimit ?? Math.min(...inputLimits),
    } : {}),
    ...(modalities?.length ? { input_modalities: modalities } : {}),
  };
}

async function readCachedModels(path: string): Promise<Map<string, Record<string, unknown>>> {
  try {
    const parsed = z.object({ models: z.array(z.object({ slug: z.string() }).passthrough()) })
      .parse(JSON.parse(await readFile(path, "utf8")));
    return new Map(parsed.models.map((model) => [model.slug, model]));
  } catch {
    // Missing/stale cache must not block a manually configured channel.
    return new Map();
  }
}

function tomlValue(value: unknown): string {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return `{ ${Object.entries(value).map(([key, entry]) => `${key} = ${tomlValue(entry)}`).join(", ")} }`;
  }
  return JSON.stringify(value);
}

export class CodexProfile {
  constructor(private readonly codexHome: string) {}

  private get catalogPath(): string {
    return join(this.codexHome, `${PROVIDER_ID}.models.json`);
  }

  private providerSettings(baseUrl: string): Record<string, unknown> {
    return {
      name: CODEX_PROVIDER_ID, base_url: baseUrl, model_catalog_url: `${baseUrl}/models`,
      env_key: PROFILE_API_KEY, wire_api: "responses", requires_openai_auth: false,
      http_headers: CHANNEL_HTTP_HEADERS,
    };
  }

  launchArgs(baseUrl: string): string[] {
    return [
      "-c", `model_catalog_json=${JSON.stringify(this.catalogPath)}`,
      ...Object.entries(CHANNEL_OVERRIDES).flatMap(([key, value]) => ["-c", `${key}=${tomlValue(value)}`]),
      // Keep the old Codex provider alias for conversations created before migration.
      ...[CODEX_PROVIDER_ID, PROVIDER_ID].flatMap((provider) => Object.entries(this.providerSettings(baseUrl)).flatMap(([key, value]) => [
        "-c", `model_providers.${provider}.${key}=${tomlValue(value)}`,
      ])),
    ];
  }

  async write(baseUrl: string, models: readonly ProviderModelEntry[], reviewModelId?: string): Promise<void> {
    const defaultModel = resolveDefaultModelId(models);
    if (!defaultModel) throw new Error("Codex Direct 至少需要一个模型。");
    const profilePath = join(this.codexHome, `${PROVIDER_ID}.config.toml`);
    const catalogPath = this.catalogPath;
    const [previousProfile, previousCatalog] = await Promise.all([readIfExists(profilePath), readIfExists(catalogPath)]);
    if (previousProfile !== undefined && !previousProfile.startsWith(PROFILE_MARKER)) {
      throw new Error("codex-direct.config.toml 已存在且由用户管理，请为插件保留独立的文件名。");
    }
    if (previousCatalog !== undefined && JSON.parse(previousCatalog)?.managed_by !== CATALOG_OWNER) {
      throw new Error("codex-direct.models.json 已存在且由用户管理，请为插件保留独立的文件名。");
    }
    const profile = PROFILE_MARKER + [
      `model_provider = ${JSON.stringify(CODEX_PROVIDER_ID)}`,
      `model = ${JSON.stringify(defaultModel)}`,
      `review_model = ${JSON.stringify(reviewModelId ?? defaultModel)}`,
      `model_catalog_json = ${JSON.stringify(catalogPath)}`,
      ...Object.entries(CHANNEL_OVERRIDES).map(([key, value]) => `${key} = ${tomlValue(value)}`),
      "",
      ...[CODEX_PROVIDER_ID, PROVIDER_ID].flatMap((provider) => [
        `[model_providers.${provider}]`,
        ...Object.entries(this.providerSettings(baseUrl)).map(([key, value]) => `${key} = ${tomlValue(value)}`),
      ]),
      "",
    ].join("\n");
    const cache = await readCachedModels(join(this.codexHome, "models_cache.json"));
    const ordered = [...models.filter((model) => model.id === defaultModel), ...models.filter((model) => model.id !== defaultModel)];
    const catalog = JSON.stringify({
      managed_by: CATALOG_OWNER, models: ordered.map((model, index) => catalogEntry(model, index, cache.get(model.id))),
    }) + "\n";
    await mkdir(this.codexHome, { recursive: true, mode: 0o700 });
    await replaceIfChanged(catalogPath, previousCatalog, catalog);
    await replaceIfChanged(profilePath, previousProfile, profile);
  }
}
