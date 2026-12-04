import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

type ThinkingOption = { id: string; label: string; isDefault?: boolean };
export type ThinkingOptions = ReadonlyMap<string, ThinkingOption[]>;

const effortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const effortLabels: Record<z.output<typeof effortSchema>, string> = {
  none: "None", minimal: "Minimal", low: "Low", medium: "Medium",
  high: "High", xhigh: "Extra High", max: "Max", ultra: "Ultra",
};
const cacheSchema = z.object({ models: z.array(z.unknown()) });
const cachedModelSchema = z.object({
  slug: z.string(),
  default_reasoning_level: z.unknown().optional(),
  supported_reasoning_levels: z.array(z.unknown()),
});
const levelSchema = z.object({ effort: effortSchema });

export async function readCodexThinkingOptions(
  path = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "models_cache.json"),
): Promise<ThinkingOptions> {
  const options = new Map<string, ThinkingOption[]>();
  let payload: unknown;
  try {
    payload = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return options;
  }
  const cache = cacheSchema.safeParse(payload);
  if (!cache.success) return options;

  for (const entry of cache.data.models) {
    const model = cachedModelSchema.safeParse(entry);
    if (!model.success) continue;
    const { slug, default_reasoning_level, supported_reasoning_levels } = model.data;
    const efforts = new Set(supported_reasoning_levels.flatMap((level) => {
      const parsed = levelSchema.safeParse(level);
      return parsed.success ? [parsed.data.effort] : [];
    }));
    if (efforts.size) {
      options.set(slug, [...efforts].map((id) => ({
        id,
        label: effortLabels[id],
        ...(id === default_reasoning_level ? { isDefault: true } : {}),
      })));
    }
  }
  return options;
}
