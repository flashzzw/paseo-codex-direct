import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { fetchRpc, saveRpc, statusRpc, type SaveInput, type Status } from "../shared/contracts";
import {
  classifyOperationError,
  deriveConnectionDraft,
  filterModelCatalog,
  type ClassifiedError,
} from "./workflow";

const MODEL_PAGE_SIZE = 30;
const SEARCH_VISIBILITY_THRESHOLD = 5;

type PluginTheme = PluginSurfaceProps["theme"];
type StatusTone = "neutral" | "success" | "warning" | "danger";

function resolveToneColor(theme: PluginTheme, tone: StatusTone): string {
  if (tone === "success") return theme.colors.statusSuccess;
  if (tone === "warning") return theme.colors.statusWarning;
  if (tone === "danger") return theme.colors.statusDanger;
  return theme.colors.foregroundMuted;
}

function formatCheckedAt(iso: string | null): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleString();
}

function describeStatusRow(
  status: Status | undefined,
  flags: { saving: boolean; fetching: boolean; loading: boolean; loadError: boolean },
): { label: string; hint: string; badge: string; tone: StatusTone } {
  if (flags.saving) {
    return {
      label: "正在保存连接配置…",
      hint: "正在将凭据写入主机本地状态并更新供应商开关。",
      badge: "保存中",
      tone: "warning",
    };
  }
  if (flags.fetching || status?.phase === "checking") {
    return {
      label: "正在获取模型目录…",
      hint: "正在请求供应商 /models 接口并同步本机思考强度档位。",
      badge: "验证中",
      tone: "warning",
    };
  }
  if (!status) {
    if (flags.loadError) {
      return {
        label: "无法读取插件状态",
        hint: "请检查主机连接状态后点击下方「刷新状态」重试。",
        badge: "读取失败",
        tone: "danger",
      };
    }
    return {
      label: flags.loading ? "正在读取主机配置…" : "等待状态响应…",
      hint: "不会在后台自动请求供应商接口。",
      badge: "读取中",
      tone: "neutral",
    };
  }

  const checkedText = formatCheckedAt(status.checkedAt);
  switch (status.phase) {
    case "available":
      return {
        label: "Codex · Direct 已启用",
        hint: checkedText
          ? `最近验证：${checkedText} · 不自动轮询或发送付费探测`
          : "模型目录已就绪；不会自动轮询或发送推理探测。",
        badge: `可用 · ${status.models.length} 个模型`,
        tone: "success",
      };
    case "unverified":
      return {
        label: "连接已保存，待获取模型",
        hint: "当前入口暂未启用；请点击「获取模型」完成验证。",
        badge: "待验证",
        tone: "warning",
      };
    case "unavailable":
      return {
        label: "Codex · Direct 当前不可用",
        hint: checkedText
          ? `最近检查：${checkedText} · 旧模型列表已清空`
          : "入口已禁用，不影响正在运行的会话。",
        badge: "已禁用",
        tone: "danger",
      };
    case "unconfigured":
    default:
      return {
        label: "尚未配置供应商连接",
        hint: "填写 API 基础地址与密钥后，保存并手动获取模型即可启用。",
        badge: "未配置",
        tone: "neutral",
      };
  }
}

function StatusPill({ theme, label, tone }: { theme: PluginTheme; label: string; tone: StatusTone }) {
  const color = resolveToneColor(theme, tone);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />
      <Text style={{ color, fontSize: 13, fontWeight: "600" }}>{label}</Text>
    </View>
  );
}

export function DirectSettings(props: PluginSurfaceProps) {
  return <DirectSettingsContent key={props.host.id} {...props} />;
}

function DirectSettingsContent({ host, theme, layout }: PluginSurfaceProps) {
  const statusCall = useRpc(statusRpc);
  const saveCall = useRpc(saveRpc);
  const fetchCall = useRpc(fetchRpc);
  const toast = useToast();
  const cache = useQueryClient();
  const queryKey = ["codex-direct", host.id, "status"];

  const query = useQuery({
    queryKey,
    queryFn: () => statusCall({}),
    retry: false,
    refetchOnWindowFocus: false,
  });

  const updateStatus = useCallback(
    (next: Status) => {
      cache.setQueryData(queryKey, next);
    },
    [cache, queryKey],
  );

  const [pipelineStage, setPipelineStage] = useState<"idle" | "saving" | "fetching">("idle");
  const [syncSignal, setSyncSignal] = useState<{ token: number; status: Status } | null>(null);
  const emitSync = useCallback((next: Status) => {
    setSyncSignal((current) => ({ token: (current?.token ?? 0) + 1, status: next }));
  }, []);

  const saveOnly = useMutation({
    mutationFn: (input: SaveInput) => saveCall(input),
    onSuccess: (next) => {
      updateStatus(next);
      emitSync(next);
      if (next.phase === "available") {
        toast.show("连接配置未变化，已保留当前可用模型目录。", { variant: "info" });
      } else {
        toast.show("连接已保存，请点击「获取模型」完成验证。", { variant: "success" });
      }
    },
  });

  const discoverOnly = useMutation({
    mutationFn: (revision: string) => fetchCall({ revision }),
    onSuccess: (next) => {
      updateStatus(next);
      if (next.phase === "available") {
        toast.show(`已启用 Codex · Direct（共 ${next.models.length} 个模型）。`, { variant: "success" });
      } else if (next.error) {
        toast.error(next.error);
      }
    },
  });

  const saveAndFetch = useMutation({
    mutationFn: async (input: SaveInput) => {
      setPipelineStage("saving");
      const saved = await saveCall(input);
      updateStatus(saved);
      emitSync(saved);
      setPipelineStage("fetching");
      return fetchCall({ revision: saved.revision });
    },
    onSuccess: (next) => {
      updateStatus(next);
      emitSync(next);
      if (next.phase === "available") {
        toast.show(`已启用 Codex · Direct（共 ${next.models.length} 个模型）。`, { variant: "success" });
      } else if (next.error) {
        toast.error(next.error);
      }
    },
    onSettled: () => {
      setPipelineStage("idle");
    },
  });

  const resetMutations = useCallback(() => {
    saveOnly.reset();
    discoverOnly.reset();
    saveAndFetch.reset();
  }, [discoverOnly, saveAndFetch, saveOnly]);

  const busy = saveOnly.isPending || discoverOnly.isPending || saveAndFetch.isPending;
  const saving = saveOnly.isPending || pipelineStage === "saving";
  const fetching = discoverOnly.isPending || pipelineStage === "fetching";
  const status = query.data;

  const activeError = classifyOperationError(saveAndFetch.error ?? saveOnly.error ?? discoverOnly.error);
  const queryError = classifyOperationError(query.error);
  const statusSummary = describeStatusRow(status, {
    saving,
    fetching,
    loading: query.isLoading,
    loadError: query.isError,
  });

  const handleCopyEndpoint = useCallback(
    async (url: string) => {
      try {
        await copyText(url);
        toast.show("已复制 API 基础地址。", { variant: "info" });
      } catch {
        toast.error("当前环境暂不支持剪贴板复制。");
      }
    },
    [toast],
  );

  const handleRefresh = useCallback(() => {
    resetMutations();
    void query.refetch();
  }, [query, resetMutations]);

  return (
    <View style={{ gap: layout.compact ? 16 : 24 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 20 }}>
        配置作用于主机「{host.label}」。保存连接并手动获取模型后，新建 Agent 时即可选择 Codex · Direct。
      </Text>

      <SettingsSection title="服务状态">
        <SettingsCard>
          <SettingsRow
            label={statusSummary.label}
            hint={statusSummary.hint}
            error={queryError?.message ?? status?.error}
          >
            <StatusPill theme={theme} label={statusSummary.badge} tone={statusSummary.tone} />
          </SettingsRow>

          {status?.baseUrl ? (
            <SettingsRow
              label={status.phase === "available" ? "当前生效地址" : "已保存地址"}
              hint={
                status.phase === "available"
                  ? "模型列表可访问；实际会话需供应商支持 OpenAI Responses API。"
                  : status.hasApiKey
                    ? "密钥已保存在此主机本地（0600 权限，不回显）。"
                    : "尚未保存 API Key。"
              }
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`复制地址 ${status.baseUrl}`}
                disabled={busy}
                hitSlop={6}
                onPress={() => {
                  void handleCopyEndpoint(status.baseUrl);
                }}
              >
                <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                  {status.baseUrl}
                </Text>
              </Pressable>
            </SettingsRow>
          ) : null}

          <SettingsAction
            label={query.isError ? "重新连接并读取主机状态" : "同步本机最新状态"}
            hint="多窗口修改配置或重载插件后，可手动刷新状态快照。"
            actionLabel={query.isFetching ? "刷新中…" : "刷新状态"}
            disabled={busy || query.isFetching}
            onPress={handleRefresh}
          />
        </SettingsCard>
      </SettingsSection>

      {status ? (
        <ConnectionForm
          status={status}
          syncSignal={syncSignal}
          busy={busy}
          savingOnly={saveOnly.isPending}
          fetchingOnly={discoverOnly.isPending}
          pipelineStage={pipelineStage}
          refreshing={query.isFetching}
          classifiedError={activeError}
          onClearError={resetMutations}
          onSaveAndFetch={(payload) => {
            resetMutations();
            saveAndFetch.mutate(payload);
          }}
          onSaveOnly={(payload) => {
            resetMutations();
            saveOnly.mutate(payload);
          }}
          onFetchSaved={() => {
            resetMutations();
            discoverOnly.mutate(status.revision);
          }}
          onReloadConflict={async () => {
            resetMutations();
            const refreshed = await query.refetch();
            if (refreshed.data) {
              emitSync(refreshed.data);
              toast.show("已加载最新连接配置。", { variant: "info" });
            }
          }}
        />
      ) : null}

      {status && status.phase === "available" && status.models.length > 0 ? (
        <ModelCatalog theme={theme} models={status.models} />
      ) : null}
    </View>
  );
}

function ConnectionForm({
  status,
  syncSignal,
  busy,
  savingOnly,
  fetchingOnly,
  pipelineStage,
  refreshing,
  classifiedError,
  onClearError,
  onSaveAndFetch,
  onSaveOnly,
  onFetchSaved,
  onReloadConflict,
}: {
  status: Status;
  syncSignal: { token: number; status: Status } | null;
  busy: boolean;
  savingOnly: boolean;
  fetchingOnly: boolean;
  pipelineStage: "idle" | "saving" | "fetching";
  refreshing: boolean;
  classifiedError: ClassifiedError | null;
  onClearError(): void;
  onSaveAndFetch(input: SaveInput): void;
  onSaveOnly(input: SaveInput): void;
  onFetchSaved(): void;
  onReloadConflict(): Promise<void>;
}) {
  const [baseUrl, setBaseUrl] = useState(status.baseUrl);
  const [apiKey, setApiKey] = useState("");
  const baseUrlInputRef = useRef<SettingsInputHandle>(null);
  const apiKeyInputRef = useRef<SettingsInputHandle>(null);
  const lastSyncedRevisionRef = useRef(status.revision);
  const lastSyncTokenRef = useRef(0);

  const applyInputValues = useCallback((nextBaseUrl: string) => {
    setBaseUrl(nextBaseUrl);
    setApiKey("");
    baseUrlInputRef.current?.replaceText(nextBaseUrl);
    apiKeyInputRef.current?.replaceText("");
  }, []);

  useEffect(() => {
    if (!syncSignal || syncSignal.token === lastSyncTokenRef.current) return;
    lastSyncTokenRef.current = syncSignal.token;
    lastSyncedRevisionRef.current = syncSignal.status.revision;
    applyInputValues(syncSignal.status.baseUrl);
  }, [applyInputValues, syncSignal]);

  const draft = deriveConnectionDraft(status, { baseUrl, apiKey });

  useEffect(() => {
    if (lastSyncedRevisionRef.current !== status.revision && !draft.canDiscard) {
      lastSyncedRevisionRef.current = status.revision;
      applyInputValues(status.baseUrl);
    }
  }, [applyInputValues, draft.canDiscard, status.baseUrl, status.revision]);

  const handleDiscard = useCallback(() => {
    onClearError();
    lastSyncedRevisionRef.current = status.revision;
    applyInputValues(status.baseUrl);
  }, [applyInputValues, onClearError, status.baseUrl, status.revision]);

  const baseUrlFieldError =
    draft.baseUrlError ?? (classifiedError?.kind === "baseUrl" ? classifiedError.message : null);
  const apiKeyFieldError =
    draft.apiKeyError ?? (classifiedError?.kind === "apiKey" ? classifiedError.message : null);
  const generalActionError = classifiedError?.kind === "general" ? classifiedError.message : null;

  const pipelineActionLabel =
    pipelineStage === "saving"
      ? "保存中…"
      : pipelineStage === "fetching"
        ? "获取中…"
        : "保存并获取";

  return (
    <SettingsSection title="连接配置">
      <SettingsCard>
        <SettingsInput
          ref={baseUrlInputRef}
          label="API 基础地址 (BASE_URL)"
          initialValue={status.baseUrl}
          onChangeText={(value) => {
            if (classifiedError) onClearError();
            setBaseUrl(value);
          }}
          placeholder="https://api.example.com/v1"
          disabled={busy}
          hint={draft.baseUrlHint}
          error={baseUrlFieldError}
        />

        <SettingsInput
          ref={apiKeyInputRef}
          label="接口密钥 (API_KEY)"
          initialValue=""
          onChangeText={(value) => {
            if (classifiedError) onClearError();
            setApiKey(value);
          }}
          secureTextEntry
          disabled={busy}
          placeholder={draft.apiKeyPlaceholder}
          hint={draft.apiKeyHint}
          error={apiKeyFieldError}
        />

        {draft.dirty ? (
          <>
            <SettingsAction
              label="保存并获取模型"
              hint={
                draft.requiresNewApiKey && !draft.hasTypedApiKey
                  ? "请先输入 API Key 后再保存并验证模型目录。"
                  : "保存连接配置并立即请求 /models，验证通过后直接启用入口。"
              }
              actionLabel={pipelineActionLabel}
              disabled={busy || !draft.canSaveAndFetch}
              error={generalActionError}
              onPress={() => {
                if (draft.savePayload) onSaveAndFetch(draft.savePayload);
              }}
            />
            <SettingsAction
              label="仅保存连接"
              hint="只将凭据保存到本机并将状态设为「待获取模型」，暂不发起网络请求。"
              actionLabel={savingOnly ? "保存中…" : "仅保存"}
              disabled={busy || !draft.canSave}
              onPress={() => {
                if (draft.savePayload) onSaveOnly(draft.savePayload);
              }}
            />
          </>
        ) : (
          <SettingsAction
            label={status.phase === "available" ? "重新获取模型目录" : "手动获取模型"}
            hint={
              !status.hasApiKey
                ? "请先填写 API 基础地址与密钥。"
                : status.phase === "available"
                  ? "重新请求 /models 并更新思考档位；若失败将清空旧列表并禁用入口。"
                  : "向已保存地址发送一次 GET /models 请求；成功后启用 Codex · Direct。"
            }
            actionLabel={
              fetchingOnly ? "获取中…" : status.phase === "available" ? "重新获取" : "获取模型"
            }
            disabled={busy || !draft.canFetchSaved}
            error={generalActionError}
            onPress={onFetchSaved}
          />
        )}

        {draft.canDiscard ? (
          <SettingsAction
            label="放弃未保存的输入"
            hint="还原为已保存的 API 基础地址并清空密钥输入框。"
            actionLabel="放弃修改"
            disabled={busy}
            onPress={handleDiscard}
          />
        ) : null}

        {classifiedError?.kind === "conflict" ? (
          <SettingsAction
            label="配置已在其他窗口更新"
            hint="加载最新配置将覆盖当前尚未保存的输入内容。"
            actionLabel={refreshing ? "加载中…" : "加载最新配置"}
            disabled={busy || refreshing}
            error={classifiedError.message}
            onPress={() => {
              void onReloadConflict();
            }}
          />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function ModelCatalog({ theme, models }: { theme: PluginTheme; models: Status["models"] }) {
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(MODEL_PAGE_SIZE);
  const filterInputRef = useRef<SettingsInputHandle>(null);
  const toast = useToast();

  const catalog = filterModelCatalog(models, query, limit);
  const showSearch = catalog.totalCount > SEARCH_VISIBILITY_THRESHOLD || catalog.query.length > 0;

  const handleClearSearch = useCallback(() => {
    setQuery("");
    setLimit(MODEL_PAGE_SIZE);
    filterInputRef.current?.replaceText("");
  }, []);

  const handleCopyModel = useCallback(
    async (modelId: string) => {
      try {
        await copyText(modelId);
        toast.show(`已复制模型 ID：${modelId}`, { variant: "info" });
      } catch {
        toast.error("当前环境暂不支持剪贴板复制。");
      }
    },
    [toast],
  );

  return (
    <SettingsSection
      title={`可选模型 · ${catalog.totalCount}`}
      trailing={
        catalog.defaultModelId ? (
          <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            默认：{catalog.defaultModelId}
          </Text>
        ) : undefined
      }
    >
      <SettingsCard>
        {showSearch ? (
          <SettingsInput
            ref={filterInputRef}
            label="搜索模型"
            initialValue=""
            onChangeText={(text) => {
              setQuery(text);
              setLimit(MODEL_PAGE_SIZE);
            }}
            placeholder="按模型 ID 筛选"
            hint={
              catalog.query
                ? `匹配 ${catalog.matchedCount} / ${catalog.totalCount} 个模型`
                : undefined
            }
          />
        ) : null}

        {catalog.visibleModels.map((model) => {
          const isDefault = model.id === catalog.defaultModelId;
          return (
            <SettingsRow
              key={model.id}
              label={model.id}
              hint={isDefault ? "新建会话未显式指定模型时的默认启动项" : undefined}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`复制模型 ID ${model.id}`}
                hitSlop={6}
                onPress={() => {
                  void handleCopyModel(model.id);
                }}
              >
                <Text
                  selectable
                  style={{
                    color: isDefault ? theme.colors.accent : theme.colors.foregroundMuted,
                    fontSize: 12,
                    fontWeight: isDefault ? "600" : "400",
                  }}
                >
                  {isDefault ? "默认模型 · 复制" : "复制 ID"}
                </Text>
              </Pressable>
            </SettingsRow>
          );
        })}

        {catalog.matchedCount === 0 ? (
          <>
            <SettingsRow
              label="没有匹配的模型"
              hint={`未找到包含「${catalog.query}」的模型 ID。`}
            />
            <SettingsAction
              label="显示全部可用模型"
              actionLabel="清空搜索"
              onPress={handleClearSearch}
            />
          </>
        ) : null}

        {catalog.remainingCount > 0 ? (
          <SettingsAction
            label={`已显示 ${catalog.visibleModels.length} / ${catalog.matchedCount} 个模型`}
            hint={`剩余 ${catalog.remainingCount} 个模型`}
            actionLabel="显示更多"
            onPress={() => setLimit((current) => current + MODEL_PAGE_SIZE)}
          />
        ) : null}
      </SettingsCard>
    </SettingsSection>
  );
}
