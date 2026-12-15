import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { PROVIDER_ID } from "../shared/contracts";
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

function catalogEntry(model: ProviderModelEntry, index: number) {
  const options = z.array(effortSchema).safeParse(model.thinkingOptions);
  const efforts = options.success ? options.data : [];
  return {
    slug: model.id,
    display_name: model.label,
    description: model.description,
    default_reasoning_level: efforts.find((effort) => effort.isDefault)?.id ?? efforts[0]?.id,
    supported_reasoning_levels: efforts.map(({ id, label }) => ({ effort: id, description: label })),
    shell_type: "unified_exec",
    visibility: "list",
    supported_in_api: true,
    priority: -index,
    base_instructions: "You are a coding assistant.",
    support_verbosity: false,
    supports_reasoning_summary_parameter: false,
    truncation_policy: { mode: "tokens", limit: 10_000 },
    experimental_supported_tools: [],
  };
}

export class CodexProfile {
  constructor(private readonly codexHome: string) {}

  private get catalogPath(): string {
    return join(this.codexHome, `${PROVIDER_ID}.models.json`);
  }

  private providerSettings(baseUrl: string): Record<string, string> {
    return { name: "Codex Direct", base_url: baseUrl, env_key: PROFILE_API_KEY, wire_api: "responses" };
  }

  launchArgs(baseUrl: string): string[] {
    return [
      "-c", `model_catalog_json=${JSON.stringify(this.catalogPath)}`,
      ...Object.entries(this.providerSettings(baseUrl)).flatMap(([key, value]) => [
        "-c", `model_providers.${PROVIDER_ID}.${key}=${JSON.stringify(value)}`,
      ]),
    ];
  }

  async write(baseUrl: string, models: readonly ProviderModelEntry[]): Promise<void> {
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
      `model_provider = ${JSON.stringify(PROVIDER_ID)}`,
      `model = ${JSON.stringify(defaultModel)}`,
      `model_catalog_json = ${JSON.stringify(catalogPath)}`,
      "",
      `[model_providers.${PROVIDER_ID}]`,
      ...Object.entries(this.providerSettings(baseUrl)).map(([key, value]) => `${key} = ${JSON.stringify(value)}`),
      "",
    ].join("\n");
    const catalog = JSON.stringify({ managed_by: CATALOG_OWNER, models: models.map(catalogEntry) }) + "\n";
    await mkdir(this.codexHome, { recursive: true, mode: 0o700 });
    await replaceIfChanged(catalogPath, previousCatalog, catalog);
    await replaceIfChanged(profilePath, previousProfile, profile);
  }
}
