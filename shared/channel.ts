// The Paseo provider ID stays stable; Codex uses this channel's provider name.
export const CODEX_PROVIDER_ID = "OpenAI";
export const INITIAL_MODEL_ID = "gpt-6.1-sol";
export const CHANNEL_HTTP_HEADERS = { "x-openai-actor-authorization": "local-image-extension" };

export const CHANNEL_OVERRIDES = {
  web_search: "live",
  "sandbox_workspace_write.network_access": true,
  "features.api_key_model_discovery": true,
  "features.image_generation": true,
  "features.goals": true,
  "agents.max_concurrent_threads_per_session": 1,
} as const;
