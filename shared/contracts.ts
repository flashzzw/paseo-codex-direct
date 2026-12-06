import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const PROVIDER_ID = "codex-direct";
export const PROVIDER_DESCRIPTION = "Managed by the Codex Direct plugin";
export const MAX_MODELS = 1000;

export const errorCodeSchema = z.enum([
  "REVISION_CONFLICT", "INVALID_BASE_URL", "INVALID_API_KEY", "API_KEY_REQUIRED_FOR_NEW_URL",
  "UNCONFIGURED_CREDENTIALS", "PROVIDER_CONFLICT", "CONFIG_FAILED", "STORAGE_FAILED",
]);

export type ErrorCode = z.output<typeof errorCodeSchema>;
export type ErrorKind = "conflict" | "baseUrl" | "apiKey" | "general";

export const ERROR_CODE_KIND: Record<ErrorCode, ErrorKind> = {
  REVISION_CONFLICT: "conflict",
  INVALID_BASE_URL: "baseUrl",
  INVALID_API_KEY: "apiKey",
  API_KEY_REQUIRED_FOR_NEW_URL: "apiKey",
  UNCONFIGURED_CREDENTIALS: "general",
  PROVIDER_CONFLICT: "general",
  CONFIG_FAILED: "general",
  STORAGE_FAILED: "general",
};

// The host preserves message strings across RPC, including this code prefix.
export class OperationError extends Error {
  readonly code: ErrorCode;
  readonly userMessage: string;

  constructor(code: ErrorCode, userMessage: string) {
    super(`[${PROVIDER_ID}:${code}] ${userMessage}`);
    this.name = "OperationError";
    this.code = code;
    this.userMessage = userMessage;
  }
}

export const modelIdSchema = z.string().min(1).max(256).regex(/^\S+$/u).regex(/^[^\u0000-\u001f\u007f]+$/u);

export const modelSchema = z.object({
  id: modelIdSchema,
  label: z.string().min(1).max(256),
});

export const stateFieldsSchema = z.object({
  revision: z.string(),
  baseUrl: z.string(),
  phase: z.enum(["unconfigured", "unverified", "checking", "available", "unavailable"]),
  checkedAt: z.string().nullable(),
  error: z.string().nullable(),
  models: z.array(modelSchema).max(MAX_MODELS),
});

export const statusSchema = stateFieldsSchema.extend({
  hasApiKey: z.boolean(),
  providerId: z.literal(PROVIDER_ID),
});

export const apiKeyInputSchema = z.string().regex(/^[^\r\n\u0000]*$/, "API Key 不能包含换行或空字符。").trim().max(8192, "API Key 不能超过 8192 个字符。");

export const saveInputSchema = z.object({
  revision: z.string(),
  baseUrl: z.string().trim().min(1, "请填写 API 基础地址。").max(2048, "API 基础地址不能超过 2048 个字符。"),
  apiKey: apiKeyInputSchema.optional(),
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
