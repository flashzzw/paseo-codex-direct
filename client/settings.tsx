import { useState } from "react";
import { Text, View } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { fetchRpc, saveRpc, statusRpc, type SaveInput, type Status } from "../shared/contracts";

const phaseLabels: Record<Status["phase"], string> = {
  unconfigured: "尚未配置",
  unverified: "待获取模型",
  checking: "正在获取模型…",
  available: "供应商可用",
  unavailable: "供应商不可用",
};

function message(error: unknown): string | undefined {
  return error instanceof Error ? error.message : error ? "操作失败，请重试。" : undefined;
}

export function DirectSettings(props: PluginSurfaceProps) {
  return <DirectSettingsContent key={props.host.id} {...props} />;
}

function DirectSettingsContent({ host, theme, layout }: PluginSurfaceProps) {
  const statusCall = useRpc(statusRpc);
  const saveCall = useRpc(saveRpc);
  const fetchCall = useRpc(fetchRpc);
  const cache = useQueryClient();
  const queryKey = ["codex-direct", host.id, "status"];
  const query = useQuery({ queryKey, queryFn: () => statusCall({}), retry: false, refetchOnWindowFocus: false });
  const update = (status: Status) => cache.setQueryData(queryKey, status);
  const save = useMutation({ mutationFn: (input: SaveInput) => saveCall(input), onSuccess: update });
  const discover = useMutation({ mutationFn: (revision: string) => fetchCall({ revision }), onSuccess: update });
  const busy = save.isPending || discover.isPending;
  const status = query.data;
  const muted = { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 20 };

  return (
    <View style={{ gap: layout.compact ? 20 : 24, backgroundColor: theme.colors.surface0 }}>
      <SettingsSection title="Codex 直连">
        <Text style={muted}>填写供应商的 API 地址与密钥，手动获取模型后即可在新建 Agent 时选择 Codex · Direct。</Text>
        <SettingsCard>
          <SettingsRow
            label={discover.isPending ? "正在获取模型…" : status ? phaseLabels[status.phase] : "正在读取配置…"}
            hint={status?.checkedAt ? `最近检查：${new Date(status.checkedAt).toLocaleString()}` : "不会自动请求供应商。"}
            error={message(query.error) ?? status?.error}
          />
          {status?.phase === "available" && <SettingsRow label={`${status.models.length} 个模型可选择`} hint="可用表示模型列表可访问；实际推理需供应商支持 Responses API。" />}
          {query.isError && <SettingsAction label="重新读取配置" actionLabel="重试" onPress={() => { void query.refetch(); }} disabled={query.isFetching} />}
        </SettingsCard>
      </SettingsSection>
      {status && (
        <ConnectionForm
          key={status.revision}
          status={status}
          busy={busy}
          saving={save.isPending}
          fetching={discover.isPending}
          error={message(save.error) ?? message(discover.error)}
          onSave={(input) => { discover.reset(); save.mutate(input); }}
          onFetch={() => { save.reset(); discover.mutate(status.revision); }}
          onReload={() => { save.reset(); discover.reset(); void query.refetch(); }}
        />
      )}
      {status && status.phase === "available" && <ModelList models={status.models} />}
    </View>
  );
}

function ConnectionForm({ status, busy, saving, fetching, error, onSave, onFetch, onReload }: {
  status: Status;
  busy: boolean;
  saving: boolean;
  fetching: boolean;
  error?: string;
  onSave(input: SaveInput): void;
  onFetch(): void;
  onReload(): void;
}) {
  const [baseUrl, setBaseUrl] = useState(status.baseUrl);
  const [apiKey, setApiKey] = useState("");
  const dirty = baseUrl.trim() !== status.baseUrl || Boolean(apiKey.trim());
  return (
    <SettingsSection title="连接设置">
      <SettingsCard>
        <SettingsInput label="BASE_URL" initialValue={status.baseUrl} onChangeText={setBaseUrl} placeholder="https://api.example.com/v1" disabled={busy} hint="不含 /models 或 /responses；省略 /v1 时会自动补上。" />
        <SettingsInput label="API_KEY" initialValue="" onChangeText={setApiKey} secureTextEntry disabled={busy} placeholder={status.hasApiKey ? "密钥已保存；留空保持不变" : "输入供应商 API Key"} hint="更换地址时需重新填写密钥。保存的密钥不会回显。" />
        <SettingsAction label="保存连接" hint="保存后入口暂不可用，需重新获取模型。" actionLabel={saving ? "保存中…" : "保存"} onPress={() => onSave({ revision: status.revision, baseUrl, ...(apiKey.trim() ? { apiKey } : {}) })} disabled={busy || !dirty || !baseUrl.trim()} error={error} />
        <SettingsAction label="手动获取模型" hint={dirty ? "请先保存修改。" : "成功后启用入口；失败则禁用入口并清空旧模型列表。"} actionLabel={fetching ? "获取中…" : "获取模型"} onPress={onFetch} disabled={busy || dirty || !status.hasApiKey} />
        {error && <SettingsAction label="配置可能已更新" actionLabel="重新读取" onPress={onReload} disabled={busy} />}
      </SettingsCard>
    </SettingsSection>
  );
}

function ModelList({ models }: { models: Status["models"] }) {
  const [filter, setFilter] = useState("");
  const [limit, setLimit] = useState(30);
  const matches = models.filter((model) => model.id.toLowerCase().includes(filter.toLowerCase()));
  return (
    <SettingsSection title={`可选模型 · ${models.length}`}>
      <SettingsCard>
        <SettingsInput label="搜索模型" onChangeText={(text) => { setFilter(text); setLimit(30); }} placeholder="输入模型名称" />
        {matches.slice(0, limit).map((model) => <SettingsRow key={model.id} label={model.id} hint={model.id === models[0]?.id ? "默认模型" : undefined} />)}
        {!matches.length && <SettingsRow label="没有匹配的模型" />}
        {matches.length > limit && <SettingsAction label={`已显示 ${limit} / ${matches.length}`} actionLabel="显示更多" onPress={() => setLimit(limit + 30)} />}
      </SettingsCard>
    </SettingsSection>
  );
}
