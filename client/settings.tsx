import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type PluginSurfaceProps, useRpc, useSubscription } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  CLOSED_INTERVAL_OPTIONS,
  fetchRpc,
  saveRpc,
  statusRpc,
  statusSubscription,
  updateAutoSyncRpc,
  type AutoSyncConfig,
  type ClosedIntervalMinutes,
  type OpenStrategy,
  type SaveInput,
  type Status,
} from "../shared/contracts";
import {
  CLOSED_INTERVAL_SELECT_OPTIONS,
  HOUR_SELECT_OPTIONS,
  OPEN_STRATEGY_SELECT_OPTIONS,
  classifyOperationError,
  deriveConnectionDraft,
  describeSchedulerSummary,
  filterModelCatalog,
  formatActiveWindowRange,
  validateActiveWindow,
  type ClassifiedError,
  type StatusTone,
} from "./workflow";

const MODEL_PAGE_SIZE = 30;
const SEARCH_VISIBILITY_THRESHOLD = 5;
const SUBSCRIPTION_INPUT = {} as const;

type PluginTheme = PluginSurfaceProps["theme"];

function resolveToneColor(theme: PluginTheme, tone: StatusTone): string {
  if (tone === "success") return theme.colors.statusSuccess;
  if (tone === "warning") return theme.colors.statusWarning;
  if (tone === "danger") return theme.colors.statusDanger;
  return theme.colors.foregroundMuted;
}

function formatDateTime(iso: string | null): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleString();
}

function parseClosedInterval(value: string): ClosedIntervalMinutes | null {
  const num = Number(value);
  return CLOSED_INTERVAL_OPTIONS.find((option) => option === num) ?? null;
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
  const syncing = flags.fetching || Boolean(status?.sync.syncing) || status?.phase === "checking";
  if (syncing && status?.phase === "available") {
    return {
      label: "Codex · Direct 已启用（正在复查目录…）",
      hint: "无损探测进行中，不影响当前可用模型列表与新建会话。",
      badge: `可用 · ${status.models.length} 个模型`,
      tone: "success",
    };
  }
  if (syncing) {
    return {
      label: "正在获取模型目录…",
      hint: "正在请求供应商 /models 接口并同步本机思考强度档位。",
      badge: "同步中",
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
      hint: "仅读取本机状态快照，不主动发送推理请求。",
      badge: "读取中",
      tone: "neutral",
    };
  }

  const checkedText = formatDateTime(status.checkedAt);
  switch (status.phase) {
    case "available":
      return {
        label: "Codex · Direct 已启用",
        hint: checkedText
          ? `最近验证：${checkedText} · 仅通过 GET /models 同步，不产生推理计费`
          : "模型目录已就绪；仅通过 GET /models 同步，不产生推理计费。",
        badge: `可用 · ${status.models.length} 个模型`,
        tone: "success",
      };
    case "unverified":
      return {
        label: "连接已保存，待获取模型",
        hint: status.autoSync.enabled
          ? "当前入口暂未启用；可点击「获取模型」立即验证，或等待自动探测。"
          : "当前入口暂未启用；请点击「获取模型」完成验证。",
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
        hint: "填写 API 基础地址与密钥后，保存并获取模型即可启用。",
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
  const updateAutoSyncCall = useRpc(updateAutoSyncRpc);
  const toast = useToast();
  const cache = useQueryClient();
  const queryKey = useMemo(() => ["codex-direct", host.id, "status"] as const, [host.id]);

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

  useSubscription(statusSubscription, SUBSCRIPTION_INPUT, updateStatus);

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

  const updateAutoSync = useMutation({
    mutationFn: (input: AutoSyncConfig) => updateAutoSyncCall(input),
    onSuccess: (next) => {
      updateStatus(next);
    },
    onError: (error) => {
      const classified = classifyOperationError(error);
      if (classified) toast.error(classified.message);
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
  const schedulerSummary = status
    ? describeSchedulerSummary(status, (iso) => formatDateTime(iso) ?? iso)
    : null;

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
        配置作用于主机「{host.label}」。保存连接并获取模型后，新建 Agent 时即可选择 Codex · Direct；可按需开启低频自动探测应对不定时开放站点。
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

          {status && schedulerSummary ? (
            <SettingsRow
              label={schedulerSummary.label}
              hint={schedulerSummary.hint}
              error={
                status.sync.pausedReason && status.sync.pausedReason !== status.error
                  ? status.sync.pausedReason
                  : null
              }
            >
              <StatusPill theme={theme} label={schedulerSummary.badge} tone={schedulerSummary.tone} />
            </SettingsRow>
          ) : null}

          {status?.sync.pausedReason && status.hasApiKey ? (
            <SettingsAction
              label="恢复自动探测"
              hint="确认地址与密钥无误后，立即执行一次手动同步以解除熔断暂停。"
              actionLabel={discoverOnly.isPending ? "重试中…" : "立即重试"}
              disabled={busy}
              onPress={() => {
                resetMutations();
                discoverOnly.mutate(status.revision);
              }}
            />
          ) : null}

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
            hint="状态流会实时同步后台探测进度；多窗口切换或重载插件后也可手动刷新。"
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

      {status ? (
        <AutoSyncSection
          status={status}
          disabled={busy || updateAutoSync.isPending}
          onUpdate={(next) => {
            updateAutoSync.mutate(next);
          }}
        />
      ) : null}

      {status && status.phase === "available" && status.models.length > 0 ? (
        <ModelCatalog theme={theme} models={status.models} />
      ) : null}
    </View>
  );
}

function AutoSyncSection({
  status,
  disabled,
  onUpdate,
}: {
  status: Status;
  disabled: boolean;
  onUpdate(next: AutoSyncConfig): void;
}) {
  const { autoSync, sync } = status;
  const [windowError, setWindowError] = useState<string | null>(null);

  useEffect(() => {
    setWindowError(null);
  }, [autoSync.activeWindow.enabled, autoSync.activeWindow.startHour, autoSync.activeWindow.endHour]);

  const patchAutoSync = useCallback(
    (patch: Partial<AutoSyncConfig>) => {
      const next: AutoSyncConfig = { ...autoSync, ...patch };
      const err = validateActiveWindow(next.activeWindow);
      if (err) {
        setWindowError(err);
        return;
      }
      setWindowError(null);
      onUpdate(next);
    },
    [autoSync, onUpdate],
  );

  const patchActiveWindow = useCallback(
    (patch: Partial<AutoSyncConfig["activeWindow"]>) => {
      patchAutoSync({ activeWindow: { ...autoSync.activeWindow, ...patch } });
    },
    [autoSync.activeWindow, patchAutoSync],
  );

  return (
    <SettingsSection title="自动同步">
      <SettingsCard>
        <SettingsSwitch
          label="自动探测站点开放状态"
          hint="在 daemon 后台低频请求 GET /models（支持 ETag/304 条件请求与随机抖动），检测到开放后自动启用 Codex · Direct；不发送任何推理请求。"
          value={autoSync.enabled}
          disabled={disabled}
          onValueChange={(enabled) => patchAutoSync({ enabled })}
        />

        {autoSync.enabled ? (
          <>
            <SettingsSelect<`${ClosedIntervalMinutes}`>
              label="未开放时探测间隔"
              hint="站点返回空列表或不可用时的基础检查间隔，附带 ±15% 随机抖动与 5 分钟全局冷却；遇到限流或 5xx 将自动指数退避。"
              value={`${autoSync.closedIntervalMinutes}`}
              options={CLOSED_INTERVAL_SELECT_OPTIONS}
              disabled={disabled}
              onValueChange={(raw) => {
                const minutes = parseClosedInterval(raw);
                if (minutes !== null) patchAutoSync({ closedIntervalMinutes: minutes });
              }}
            />

            <SettingsSelect<OpenStrategy>
              label="检测到开放后自动放缓"
              hint="入口进入可用状态后切换为更低频率，或完全停止定时轮询仅在会话失败/手动刷新时复查。"
              value={autoSync.openStrategy}
              options={OPEN_STRATEGY_SELECT_OPTIONS}
              disabled={disabled}
              onValueChange={(openStrategy) => patchAutoSync({ openStrategy })}
            />

            <SettingsSwitch
              label="仅在指定时间段探测"
              hint={`当前：${formatActiveWindowRange(autoSync.activeWindow)}（宿主机时区：${sync.hostTimeZone}）。时段外完全休眠零请求，不影响手动获取。`}
              value={autoSync.activeWindow.enabled}
              disabled={disabled}
              onValueChange={(enabled) => patchActiveWindow({ enabled })}
            />

            {autoSync.activeWindow.enabled ? (
              <>
                <SettingsSelect
                  label="探测开始时间"
                  hint="按宿主机本地时间整点生效；开始时间晚于结束时间表示跨午夜时段。"
                  value={String(autoSync.activeWindow.startHour)}
                  options={HOUR_SELECT_OPTIONS}
                  disabled={disabled}
                  error={windowError}
                  onValueChange={(raw) => {
                    const startHour = Number(raw);
                    if (Number.isInteger(startHour)) patchActiveWindow({ startHour });
                  }}
                />

                <SettingsSelect
                  label="探测结束时间"
                  hint={`生效范围：${formatActiveWindowRange(autoSync.activeWindow)}（例如 20:00 – 次日 02:00）。`}
                  value={String(autoSync.activeWindow.endHour)}
                  options={HOUR_SELECT_OPTIONS}
                  disabled={disabled}
                  error={windowError}
                  onValueChange={(raw) => {
                    const endHour = Number(raw);
                    if (Number.isInteger(endHour)) patchActiveWindow({ endHour });
                  }}
                />
              </>
            ) : null}

            <SettingsSwitch
              label="开放时发送通知"
              hint="后台探测发现入口从不可用变为可用时发送 Paseo 通知。"
              value={autoSync.notifyOnOpen}
              disabled={disabled}
              onValueChange={(notifyOnOpen) => patchAutoSync({ notifyOnOpen })}
            />

            <SettingsSwitch
              label="模型目录变更时通知"
              hint="已开放状态下检测到新增或下线模型时发送通知。"
              value={autoSync.notifyOnCatalogChange}
              disabled={disabled}
              onValueChange={(notifyOnCatalogChange) => patchAutoSync({ notifyOnCatalogChange })}
            />
          </>
        ) : null}

        <SettingsSwitch
          label="会话启动 / 失败时自动校验"
          hint="创建或恢复会话前若入口不可用，按 5 分钟冷却规则快速复查一次（5 秒超时）；会话失败后静默校验站点是否已关闭。"
          value={autoSync.hookSelfHeal}
          disabled={disabled}
          onValueChange={(hookSelfHeal) => patchAutoSync({ hookSelfHeal })}
        />
      </SettingsCard>
    </SettingsSection>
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
                  ? "立即请求 /models 并更新思考档位（不受探测时段与冷却限制）。"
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
