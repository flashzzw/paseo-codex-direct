import { z } from "zod";
import { MAX_MODELS, modelIdSchema, type Model } from "../shared/contracts";
import type { ThinkingOptions } from "./thinking-options";
import { CODEX_PROVIDER_ID, INITIAL_MODEL_ID } from "../shared/channel";
import { modelMetadataSchema } from "../shared/model-metadata";

export interface ProviderModelEntry {
  id: string;
  label: string;
  description?: string;
  isDefault?: boolean;
  thinkingOptions?: unknown;
  [key: string]: unknown;
}

export const publishedModelSchema = z.object({
  id: modelIdSchema,
  label: z.string().min(1).max(256),
  isDefault: z.boolean().optional(),
  thinkingOptions: z.unknown().optional(),
  metadata: modelMetadataSchema.optional(),
});

export type PublishedModel = z.output<typeof publishedModelSchema>;

const rawProviderModelSchema = z.object({
  id: modelIdSchema,
  label: z.string().min(1).max(256).optional(),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
  thinkingOptions: z.unknown().optional(),
  metadata: modelMetadataSchema.optional(),
}).passthrough();

function cloneValue<Value>(value: Value): Value {
  return value === undefined ? value : structuredClone(value);
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined || left === null || right === null) return false;
  if (typeof left !== typeof right) return false;

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }

  if (typeof left === "object" && typeof right === "object") {
    const leftObj = left as Record<string, unknown>;
    const rightObj = right as Record<string, unknown>;
    const keys = new Set([
      ...Object.keys(leftObj).filter((key) => leftObj[key] !== undefined),
      ...Object.keys(rightObj).filter((key) => rightObj[key] !== undefined),
    ]);
    for (const key of keys) {
      if (!deepEqual(leftObj[key], rightObj[key])) return false;
    }
    return true;
  }

  return false;
}

function cloneEntry(entry: ProviderModelEntry): ProviderModelEntry {
  return cloneValue(entry);
}

function parseModelArray(raw: readonly unknown[] | undefined): { ok: true; models: ProviderModelEntry[] } | { ok: false } {
  if (raw === undefined) return { ok: true, models: [] };
  const models: ProviderModelEntry[] = [];
  for (const item of raw) {
    const parsed = rawProviderModelSchema.safeParse(item);
    if (!parsed.success) return { ok: false };
    const { id, label, ...rest } = parsed.data;
    models.push({
      ...cloneValue(rest),
      id,
      label: label ?? id,
    });
  }
  return { ok: true, models };
}

/**
 * Extracts Paseo's effective model list (`models` overlaid with `additionalModels`).
 * Returns `ok: false` if any entry is malformed or contains an invalid model ID.
 */
export function extractEffectiveProviderModels(provider: {
  models?: readonly unknown[];
  additionalModels?: readonly unknown[];
} | undefined): { ok: true; models: ProviderModelEntry[] } | { ok: false; models: [] } {
  if (!provider) return { ok: true, models: [] };
  const base = parseModelArray(provider.models);
  if (!base.ok) return { ok: false, models: [] };
  const additional = parseModelArray(provider.additionalModels);
  if (!additional.ok) return { ok: false, models: [] };

  const merged = new Map<string, ProviderModelEntry>();
  for (const model of base.models) {
    if (!merged.has(model.id)) {
      merged.set(model.id, model);
    }
  }
  const overlayDefaults = new Set(
    additional.models.filter((model) => model.isDefault === true).map((model) => model.id),
  );
  for (const model of additional.models) {
    const existing = merged.get(model.id);
    merged.set(model.id, existing ? { ...existing, ...model } : model);
  }

  const combined = [...merged.values()];
  if (combined.length > MAX_MODELS) {
    return { ok: false, models: [] };
  }
  if (overlayDefaults.size === 0) {
    return { ok: true, models: combined };
  }
  return {
    ok: true,
    models: combined.map((model) => (
      overlayDefaults.has(model.id)
        ? { ...model, isDefault: true }
        : model.isDefault
          ? { ...model, isDefault: false }
          : model
    )),
  };
}

export function buildRemoteBaseModels(
  models: readonly Model[],
  thinkingOptions?: ThinkingOptions,
): PublishedModel[] {
  const defaultId = models.find((model) => model.id === INITIAL_MODEL_ID)?.id ?? models[0]?.id;
  return models.map((model) => {
    const thinking = thinkingOptions?.get(model.id);
    return {
      id: model.id,
      label: model.label,
      isDefault: model.id === defaultId,
      ...(thinking !== undefined ? { thinkingOptions: cloneValue(thinking) } : {}),
    };
  });
}

export function resolveDefaultModelId(models: readonly Pick<ProviderModelEntry, "id" | "isDefault">[]): string | null {
  return models.find((model) => model.isDefault === true)?.id ?? models[0]?.id ?? null;
}

export function expectedCommandForModel(
  modelId: string | null | undefined, profileArgs: readonly string[] = [], reviewModelId?: string, executable = "codex",
): string[] {
  const command = [executable, "-c", `model_provider=${JSON.stringify(CODEX_PROVIDER_ID)}`, ...profileArgs];
  return modelId ? [...command, "-c", `model=${JSON.stringify(modelId)}`, "-c", `review_model=${JSON.stringify(reviewModelId ?? modelId)}`] : command;
}

export function codexExecutable(command: readonly string[] | undefined): string {
  const executable = command?.[0];
  return executable && /^codex(?:\.exe|\.cmd)?$/i.test(executable.split(/[\\/]/).at(-1) ?? "") ? executable : "codex";
}

export function isAllowedProviderCommand(
  command: readonly string[] | undefined,
  allowedDefaultModelIds: readonly (string | null | undefined)[],
  profileArgs?: readonly string[],
  reviewModelId?: string,
): boolean {
  if (!command) return false;
  const candidates = new Set<string>();
  for (const id of allowedDefaultModelIds) {
    if (id) candidates.add(id);
  }
  if (candidates.size === 0) {
    return deepEqual(command, expectedCommandForModel(null, profileArgs, reviewModelId, codexExecutable(command)));
  }
  for (const id of candidates) {
    if (deepEqual(command, expectedCommandForModel(id, profileArgs, reviewModelId, codexExecutable(command)))) {
      return true;
    }
  }
  return false;
}

function normalizeDefaultFlags(models: ProviderModelEntry[]): ProviderModelEntry[] {
  if (models.length === 0) return [];
  const defaultIndex = models.findIndex((model) => model.isDefault === true);
  const effectiveDefaultIndex = defaultIndex >= 0 ? defaultIndex : 0;
  return models.map((model, index) => ({
    ...model,
    isDefault: index === effectiveDefaultIndex,
  }));
}

/**
 * Three-way merges remote discovery (`nextBase`) with the live Paseo catalog (`currentLive`)
 * relative to the previous remote baseline (`previousBase`), preserving external customizations
 * (such as custom models, metadata edits, ordering, and exclusions applied via Model Sync) while
 * still propagating newly discovered models, remote removals, and untouched local thinking options.
 */
export function mergeProviderCatalog(input: {
  previousBase: readonly PublishedModel[];
  previousBaseHasThinking: boolean;
  currentLive: readonly ProviderModelEntry[];
  nextBase: readonly PublishedModel[];
}): ProviderModelEntry[] {
  const { previousBase, previousBaseHasThinking, currentLive, nextBase } = input;
  if (currentLive.length === 0) {
    return nextBase.map((model) => cloneEntry({ ...model }));
  }

  const prevBaseById = new Map(previousBase.map((model) => [model.id, model]));
  const nextBaseById = new Map(nextBase.map((model) => [model.id, model]));
  const liveIds = new Set(currentLive.map((model) => model.id));

  const merged: ProviderModelEntry[] = [];
  for (const live of currentLive) {
    const next = nextBaseById.get(live.id);
    const prev = prevBaseById.get(live.id);

    if (!next) {
      // Drop models that were previously discovered remotely and are no longer offered;
      // keep models added externally (e.g. custom models from Model Sync).
      if (!prev) {
        merged.push(cloneEntry(live));
      }
      continue;
    }

    const updated: ProviderModelEntry = cloneEntry(live);

    if (prev && live.label === prev.label) {
      updated.label = next.label;
    }

    if (prev) {
      const thinkingUntouched = previousBaseHasThinking && deepEqual(live.thinkingOptions, prev.thinkingOptions);
      if (thinkingUntouched) {
        if (next.thinkingOptions !== undefined) {
          updated.thinkingOptions = cloneValue(next.thinkingOptions);
        } else {
          delete updated.thinkingOptions;
        }
      } else if (!previousBaseHasThinking && live.thinkingOptions === undefined && next.thinkingOptions !== undefined) {
        updated.thinkingOptions = cloneValue(next.thinkingOptions);
      }
    } else if (live.thinkingOptions === undefined && next.thinkingOptions !== undefined) {
      updated.thinkingOptions = cloneValue(next.thinkingOptions);
    }

    merged.push(updated);
  }

  for (const next of nextBase) {
    if (liveIds.has(next.id)) continue;
    // Respect models explicitly removed from the live catalog since the previous remote sync;
    // append genuinely new remote models.
    if (prevBaseById.has(next.id)) continue;
    merged.push({
      ...cloneEntry({ ...next }),
      isDefault: false,
    });
  }

  if (merged.length === 0) {
    return nextBase.map((model) => cloneEntry({ ...model }));
  }

  return normalizeDefaultFlags(merged);
}

export function sameProviderCatalog(
  left: readonly ProviderModelEntry[],
  right: readonly ProviderModelEntry[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((entry, index) => {
    const other = right[index]!;
    if (entry.id !== other.id || entry.label !== other.label) return false;
    if (Boolean(entry.isDefault) !== Boolean(other.isDefault)) return false;
    return deepEqual(
      { ...entry, isDefault: undefined },
      { ...other, isDefault: undefined },
    );
  });
}
