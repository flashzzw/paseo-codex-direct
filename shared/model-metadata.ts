import { z } from "zod";

// Shared with Model Sync's versioned catalog contract. Only verified Codex fields
// are mapped to runtime capabilities; prices/output limits remain descriptive.
export const modelMetadataSchema = z.object({
  contextLimit: z.number().int().positive().optional(),
  inputLimit: z.number().int().positive().optional(),
  outputLimit: z.number().int().positive().optional(),
  modalitiesInput: z.array(z.string()).optional(),
  modalitiesOutput: z.array(z.string()).optional(),
  toolCall: z.boolean().optional(),
  attachment: z.boolean().optional(),
  costInput: z.number().nonnegative().optional(),
  costOutput: z.number().nonnegative().optional(),
});
