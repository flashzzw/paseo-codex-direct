import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const PROVIDER_ID = "codex-direct";
export const PROVIDER_DESCRIPTION = "Managed by the Codex Direct plugin";
export const MAX_MODELS = 1000;

export const modelSchema = z.object({
  id: z.string().min(1).max(256),
  label: z.string().min(1).max(256),
});

export const statusSchema = z.object({
  revision: z.string(),
  baseUrl: z.string(),
  hasApiKey: z.boolean(),
  phase: z.enum(["unconfigured", "unverified", "checking", "available", "unavailable"]),
  checkedAt: z.string().nullable(),
  error: z.string().nullable(),
  models: z.array(modelSchema).max(MAX_MODELS),
  providerId: z.literal(PROVIDER_ID),
});

export const saveInputSchema = z.object({
  revision: z.string(),
  baseUrl: z.string().trim().min(1).max(2048),
  apiKey: z.string().trim().max(8192).optional(),
}).strict();

export const statusRpc = defineRpc({ name: "codex-direct.status", input: z.object({}), output: statusSchema });
export const saveRpc = defineRpc({ name: "codex-direct.save", input: saveInputSchema, output: statusSchema });
export const fetchRpc = defineRpc({
  name: "codex-direct.fetch-models",
  input: z.object({ revision: z.string() }).strict(),
  output: statusSchema,
});

export type Model = z.output<typeof modelSchema>;
export type Status = z.output<typeof statusSchema>;
export type SaveInput = z.output<typeof saveInputSchema>;
