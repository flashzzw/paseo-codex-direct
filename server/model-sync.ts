import { z } from "zod";
import { MAX_MODELS, modelIdSchema } from "../shared/contracts";
import type { ProviderModelEntry } from "./catalog-merge";
import { withLocalPaseo } from "./connection";

const resolver = "model-sync.resolve-codex-direct-catalog-v1";
const resolvedCatalog = z.object({
  models: z.array(z.object({
    id: modelIdSchema,
    label: z.string().min(1).max(256),
    description: z.string().optional(),
    isDefault: z.boolean().optional(),
    thinkingOptions: z.array(z.object({
      id: z.string().min(1), label: z.string(), description: z.string().optional(), isDefault: z.boolean().optional(),
    })).optional(),
  })).max(MAX_MODELS).refine((models) => new Set(models.map((model) => model.id)).size === models.length),
});

export function resolveModelSyncCatalog(home: string, models: readonly ProviderModelEntry[]): Promise<ProviderModelEntry[] | null> {
  return withLocalPaseo(home, async (_paseo, client) => {
    try {
      const reply = await client.invokePluginRpc("model-sync", resolver, { models });
      return resolvedCatalog.parse(reply).models;
    } catch (error) {
      if (error instanceof Error && error.message === `Unknown RPC method: ${resolver}`) return null;
      const installed = await client.listPlugins();
      if (!installed.some(({ id }) => id === "model-sync")) return null;
      throw error;
    }
  });
}
