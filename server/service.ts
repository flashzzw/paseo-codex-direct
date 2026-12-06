import { randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import { z } from "zod";
import { OperationError, PROVIDER_DESCRIPTION, PROVIDER_ID, apiKeyInputSchema, type ErrorCode, type Model, type SaveInput, type Status } from "../shared/contracts";
import { normalizeSavedBaseUrl } from "../shared/endpoint";
import { CatalogError, fetchModels, normalizeBaseUrl } from "./catalog";
import type { State, Store } from "./store";
import { readCodexThinkingOptions, type ThinkingOptions } from "./thinking-options";

type ConfigApi = PaseoApi["config"];
const providerSchema = z.object({
  extends: z.string().optional(),
  enabled: z.boolean().optional(),
  description: z.string().optional(),
  command: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  models: z.array(z.object({ id: z.string() })).optional(),
  additionalModels: z.array(z.unknown()).optional(),
});
type Provider = z.output<typeof providerSchema>;

export class ConfigError extends Error {
  constructor(message: string, readonly code: Extract<ErrorCode, "PROVIDER_CONFLICT" | "CONFIG_FAILED"> = "CONFIG_FAILED") {
    super(message);
  }
}

export function publicStatus(state: State): Status {
  const { apiKey, ...rest } = state;
  return { ...rest, hasApiKey: Boolean(apiKey), providerId: PROVIDER_ID };
}

function expectedCommand(state: State): string[] {
  return state.models[0] ? ["codex", "-c", `model=${JSON.stringify(state.models[0].id)}`] : ["codex"];
}

function providerConfig(state: State, enabled: boolean, thinkingOptions?: ThinkingOptions) {
  return {
    extends: "codex" as const,
    label: "Codex · Direct",
    description: PROVIDER_DESCRIPTION,
    enabled,
    command: expectedCommand(state),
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
    JSON.stringify(provider.command) === JSON.stringify(expectedCommand(state)) &&
    provider.env?.OPENAI_BASE_URL === state.baseUrl && provider.env?.OPENAI_API_KEY === state.apiKey &&
    JSON.stringify(provider.models?.map((model) => model.id)) === JSON.stringify(state.models.map((model) => model.id)) &&
    !provider.additionalModels?.length);
}

export class DirectService {
  private pending: Promise<unknown> = Promise.resolve();
  private readonly lifetime = new AbortController();
  private checking: State | undefined;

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

  private async readState(): Promise<State> {
    try {
      return await this.store.read();
    } catch {
      throw new OperationError("STORAGE_FAILED", "无法读取本地插件状态，请检查状态文件权限或格式。");
    }
  }

  private async writeState(state: State): Promise<void> {
    try {
      await this.store.write(state);
    } catch {
      throw new OperationError("STORAGE_FAILED", "无法写入本地插件状态，请检查磁盘空间或权限后重试。");
    }
  }

  private async readProvider(config: ConfigApi): Promise<Provider | undefined> {
    try {
      const provider = (await config.get()).config.providers?.[PROVIDER_ID];
      return provider === undefined ? undefined : providerSchema.parse(provider);
    } catch {
      throw new ConfigError("无法读取 Paseo 供应商配置。");
    }
  }

  private async apply(config: ConfigApi, state: State, enabled: boolean): Promise<void> {
    const current = await this.readProvider(config);
    if (current && current.description !== PROVIDER_DESCRIPTION) {
      throw new ConfigError("codex-direct 已被其他配置占用，插件不会覆盖它。", "PROVIDER_CONFLICT");
    }
    try {
      const thinkingOptions = enabled ? await this.readThinkingOptions() : undefined;
      await config.patch({ providers: { [PROVIDER_ID]: providerConfig(state, enabled, thinkingOptions) } });
    } catch {
      throw new ConfigError("无法更新 Paseo 供应商配置，请重新获取模型。");
    }
    const applied = await this.readProvider(config);
    if (enabled ? !matchesProvider(applied, state) : applied?.enabled !== false) {
      throw new ConfigError("Paseo 配置未按预期生效，请检查是否有其他插件在修改该供应商。");
    }
  }

  status(config: ConfigApi): Promise<Status> {
    if (this.checking) return Promise.resolve(publicStatus(this.checking));
    return this.queue(() => this.readStatus(config));
  }

  private async readStatus(config: ConfigApi): Promise<Status> {
    const state = await this.readState();
    if (state.phase === "checking") {
      return publicStatus({ ...state, phase: "unavailable", models: [], error: "上次获取已中断，请手动重新获取模型。" });
    }
    if (state.phase === "available") {
      try {
        if (!matchesProvider(await this.readProvider(config), state)) {
          return publicStatus({ ...state, phase: "unavailable", models: [], error: "供应商配置已被修改，请重新获取模型。" });
        }
      } catch (error) {
        return publicStatus({
          ...state, phase: "unavailable", models: [],
          error: error instanceof ConfigError ? error.message : "无法读取 Paseo 供应商配置。",
        });
      }
    }
    return publicStatus(state);
  }

  save(input: SaveInput, config: ConfigApi): Promise<Status> {
    return this.queue(async () => {
      const current = await this.readState();
      if (current.revision !== input.revision) {
        throw new OperationError("REVISION_CONFLICT", "配置已在其他窗口更新，请刷新后重试。");
      }
      let baseUrl: string;
      try {
        baseUrl = normalizeBaseUrl(input.baseUrl);
      } catch (error) {
        throw new OperationError("INVALID_BASE_URL", error instanceof CatalogError ? error.message : "BASE_URL 不是有效地址。");
      }
      if (input.apiKey !== undefined && !apiKeyInputSchema.safeParse(input.apiKey).success) {
        throw new OperationError("INVALID_API_KEY", "请填写有效 API Key。");
      }
      const typedKey = input.apiKey?.trim() ?? "";
      const apiKey = typedKey || current.apiKey;
      if (!apiKey || !apiKeyInputSchema.safeParse(apiKey).success) {
        throw new OperationError("INVALID_API_KEY", "请填写有效 API Key。");
      }
      const currentNormalizedBaseUrl = normalizeSavedBaseUrl(current.baseUrl);
      if (baseUrl !== currentNormalizedBaseUrl && !typedKey) {
        throw new OperationError("API_KEY_REQUIRED_FOR_NEW_URL", "更换 BASE_URL 时请重新填写 API Key，避免将原密钥发送到其他地址。");
      }
      if (baseUrl === currentNormalizedBaseUrl && apiKey === current.apiKey) return this.readStatus(config);
      const state: State = { revision: randomUUID(), baseUrl, apiKey, phase: "unverified", checkedAt: null, error: null, models: [] };
      try {
        await this.apply(config, state, false);
      } catch (error) {
        if (error instanceof ConfigError) throw new OperationError(error.code, error.message);
        throw new OperationError("CONFIG_FAILED", "无法更新 Paseo 供应商配置，请重试。");
      }
      await this.writeState(state);
      return publicStatus(state);
    });
  }

  fetch(revision: string, config: ConfigApi): Promise<Status> {
    return this.queue(async () => {
      let state = await this.readState();
      if (state.revision !== revision) {
        throw new OperationError("REVISION_CONFLICT", "配置已更新，请刷新后重新获取模型。");
      }
      if (!state.baseUrl || !state.apiKey) {
        throw new OperationError("UNCONFIGURED_CREDENTIALS", "请先保存 BASE_URL 和 API Key。");
      }
      try {
        state = { ...state, phase: "checking", error: null, models: [] };
        await this.apply(config, state, false);
        await this.store.write(state);
        this.checking = state;
        const models = await this.discover(state.baseUrl, state.apiKey, this.lifetime.signal);
        if (this.lifetime.signal.aborted) throw new CatalogError("获取已取消，请重新获取模型。");
        state = { ...state, phase: "available", models, checkedAt: new Date().toISOString() };
        await this.apply(config, state, true);
        await this.store.write(state);
      } catch (error) {
        state = {
          ...state, phase: "unavailable", models: [], checkedAt: new Date().toISOString(),
          error: error instanceof CatalogError || error instanceof ConfigError
            ? error.message : "模型获取或 Paseo 配置更新失败，请重试。",
        };
        if (!(error instanceof ConfigError && error.code === "PROVIDER_CONFLICT")) {
          try {
            await this.apply(config, state, false);
          } catch {
            state.error += " Paseo 禁用操作未确认，请暂勿使用该入口。";
          }
        }
        try {
          await this.store.write(state);
        } catch {
          state.error += " 本地状态保存失败，请检查磁盘空间或权限。";
        }
      } finally {
        this.checking = undefined;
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
