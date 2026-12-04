import { randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import { PROVIDER_DESCRIPTION, PROVIDER_ID, type Model, type SaveInput, type Status } from "../shared/contracts";
import { CatalogError, fetchModels, normalizeBaseUrl } from "./catalog";
import type { State, Store } from "./store";
import { readCodexThinkingOptions, type ThinkingOptions } from "./thinking-options";

type ConfigApi = PaseoApi["config"];
const providerSchema = z.object({
  extends: z.string().optional(),
  enabled: z.boolean().optional(),
  description: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  models: z.array(z.object({ id: z.string() })).optional(),
  additionalModels: z.array(z.unknown()).optional(),
});
type Provider = z.output<typeof providerSchema>;

export function publicStatus(state: State): Status {
  const { apiKey, ...rest } = state;
  return { ...rest, hasApiKey: Boolean(apiKey), providerId: PROVIDER_ID };
}

function providerConfig(state: State, enabled: boolean, thinkingOptions?: ThinkingOptions) {
  return {
    extends: "codex" as const,
    label: "Codex · Direct",
    description: PROVIDER_DESCRIPTION,
    enabled,
    command: state.models[0] ? ["codex", "-c", `model=${JSON.stringify(state.models[0].id)}`] : ["codex"],
    env: { OPENAI_BASE_URL: state.baseUrl, OPENAI_API_KEY: state.apiKey },
    models: enabled ? state.models.map((model, index) => ({
      ...model,
      isDefault: index === 0,
      thinkingOptions: thinkingOptions?.get(model.id),
    })) : [],
    additionalModels: [],
  };
}

function matchesProvider(provider: Provider | undefined, state: State): boolean {
  return Boolean(provider && provider.enabled !== false && provider.extends === "codex" &&
    provider.env?.OPENAI_BASE_URL === state.baseUrl && provider.env?.OPENAI_API_KEY === state.apiKey &&
    JSON.stringify(provider.models?.map((model) => model.id)) === JSON.stringify(state.models.map((model) => model.id)) &&
    !provider.additionalModels?.length);
}

export class DirectService {
  private pending: Promise<unknown> = Promise.resolve();
  private readonly lifetime = new AbortController();
  private checking = false;

  constructor(
    private readonly store: Store,
    private readonly discover: (baseUrl: string, apiKey: string, signal: AbortSignal) => Promise<Model[]> =
      (baseUrl, apiKey, signal) => fetchModels(baseUrl, apiKey, { signal }),
    private readonly readThinkingOptions: () => Promise<ThinkingOptions> = readCodexThinkingOptions,
  ) {}

  close(): Promise<unknown> {
    this.lifetime.abort();
    return this.pending;
  }

  private queue<Result>(operation: () => Promise<Result>): Promise<Result> {
    const next = this.pending.then(operation);
    this.pending = next.catch(() => undefined);
    return next;
  }

  private async readProvider(config: ConfigApi): Promise<Provider | undefined> {
    try {
      const provider = (await config.get()).config.providers?.[PROVIDER_ID];
      return provider === undefined ? undefined : providerSchema.parse(provider);
    } catch {
      throw new Error("无法读取 Paseo 供应商配置。");
    }
  }

  private async apply(config: ConfigApi, state: State, enabled: boolean): Promise<void> {
    const current = await this.readProvider(config);
    if (current && current.description !== PROVIDER_DESCRIPTION) {
      throw new Error("codex-direct 已被其他配置占用，插件不会覆盖它。");
    }
    try {
      const thinkingOptions = enabled ? await this.readThinkingOptions() : undefined;
      await config.patch({ providers: { [PROVIDER_ID]: providerConfig(state, enabled, thinkingOptions) } });
    } catch {
      throw new Error("无法更新 Paseo 供应商配置，请重新获取模型。");
    }
    const applied = await this.readProvider(config);
    if (enabled ? !matchesProvider(applied, state) : applied?.enabled !== false) {
      throw new Error("Paseo 配置未按预期生效，请检查是否有其他插件在修改该供应商。");
    }
  }

  async status(config: ConfigApi): Promise<Status> {
    const state = await this.store.read();
    if (state.phase === "checking" && !this.checking) {
      return publicStatus({ ...state, phase: "unavailable", models: [], error: "上次获取已中断，请手动重新获取模型。" });
    }
    if (state.phase === "available" && !matchesProvider(await this.readProvider(config), state)) {
      return publicStatus({ ...state, phase: "unavailable", models: [], error: "供应商配置已被修改，请重新获取模型。" });
    }
    return publicStatus(state);
  }

  save(input: SaveInput, config: ConfigApi): Promise<Status> {
    return this.queue(async () => {
      const current = await this.store.read();
      if (current.revision !== input.revision) throw new Error("配置已在其他窗口更新，请刷新后重试。");
      const baseUrl = normalizeBaseUrl(input.baseUrl);
      const apiKey = input.apiKey?.trim() || current.apiKey;
      if (!apiKey || /[\r\n\u0000]/.test(apiKey)) throw new Error("请填写有效 API Key。");
      if (baseUrl !== current.baseUrl && !input.apiKey?.trim()) {
        throw new Error("更换 BASE_URL 时请重新填写 API Key，避免将原密钥发送到其他地址。");
      }
      const state: State = { revision: randomUUID(), baseUrl, apiKey, phase: "unverified", checkedAt: null, error: null, models: [] };
      await this.apply(config, state, false);
      await this.store.write(state);
      return publicStatus(state);
    });
  }

  fetch(revision: string, config: ConfigApi): Promise<Status> {
    return this.queue(async () => {
      let state = await this.store.read();
      if (state.revision !== revision) throw new Error("配置已更新，请刷新后重新获取模型。");
      if (!state.baseUrl || !state.apiKey) throw new Error("请先保存 BASE_URL 和 API Key。");
      state = { ...state, phase: "checking", error: null, models: [] };
      await this.apply(config, state, false);
      await this.store.write(state);
      this.checking = true;
      try {
        const models = await this.discover(state.baseUrl, state.apiKey, this.lifetime.signal);
        if (this.lifetime.signal.aborted) throw new CatalogError("获取已取消，请重新获取模型。");
        state = { ...state, phase: "available", models, checkedAt: new Date().toISOString() };
        await this.apply(config, state, true);
        await this.store.write(state);
      } catch (error) {
        state = {
          ...state, phase: "unavailable", models: [], checkedAt: new Date().toISOString(),
          error: error instanceof CatalogError ? error.message : "模型获取或 Paseo 配置更新失败，请重试。",
        };
        try {
          await this.apply(config, state, false);
        } catch {
          state.error += " Paseo 禁用操作未确认，请暂勿使用该入口。";
        }
        await this.store.write(state);
      } finally {
        this.checking = false;
      }
      return publicStatus(state);
    });
  }

  async assertAvailable(config: ConfigApi, model?: string | null): Promise<void> {
    const status = await this.status(config);
    if (status.phase !== "available") throw new Error("Codex Direct 当前不可用，请在插件设置中手动获取模型。");
    if (model && !status.models.some((entry) => entry.id === model)) {
      throw new Error("所选模型不在当前供应商列表中，请重新选择。");
    }
  }
}
