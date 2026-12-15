import { z } from "zod";
import { MAX_MODELS, modelIdSchema } from "../shared/contracts";
import type { ProviderModelEntry } from "./catalog-merge";
import { withLocalPaseo } from "./connection";
import { modelMetadataSchema } from "../shared/model-metadata";

const resolver = "model-sync.resolve-codex-direct-catalog-v1";
const resolverV2 = "model-sync.resolve-codex-direct-catalog-v2";
export const resolvedCatalogSchema = z.object({
  reviewModelId: modelIdSchema.optional(),
  models: z.array(z.object({
    id: modelIdSchema,
    label: z.string().min(1).max(256),
    description: z.string().optional(),
    isDefault: z.boolean().optional(),
    metadata: modelMetadataSchema.optional(),
    thinkingOptions: z.array(z.object({
      id: z.string().min(1), label: z.string(), description: z.string().optional(), isDefault: z.boolean().optional(),
    })).optional(),
  })).max(MAX_MODELS).refine((models) => new Set(models.map((model) => model.id)).size === models.length),
});
export type ResolvedCatalog = z.output<typeof resolvedCatalogSchema>;

export function resolveModelSyncCatalog(home: string, models: readonly ProviderModelEntry[]): Promise<ResolvedCatalog | null> {
  return withLocalPaseo(home, async (_paseo, client) => {
    try {
      let reply: unknown;
      try {
        reply = await client.invokePluginRpc("model-sync", resolverV2, { models });
      } catch (error) {
        if (!(error instanceof Error) || error.message !== `Unknown RPC method: ${resolverV2}`) throw error;
        reply = await client.invokePluginRpc("model-sync", resolver, { models });
      }
      return resolvedCatalogSchema.parse(reply);
    } catch (error) {
      if (error instanceof Error && error.message === `Unknown RPC method: ${resolver}`) return null;
      const installed = await client.listPlugins();
      if (!installed.some(({ id }) => id === "model-sync")) return null;
      throw error;
    }
  });
}
