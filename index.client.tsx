import type { PluginClientContext } from "@getpaseo/plugin/client";
import { DirectSettings } from "./client/settings";
import { fetchRpc, statusRpc } from "./shared/contracts";

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: "connection",
    title: "供应商与模型",
    icon: "Cable",
    Component: DirectSettings,
  });

  const removeCommand = client.addCommandCenterItem({
    id: "sync-models",
    title: "Codex Direct：立即同步模型",
    icon: "RefreshCw",
    context: "global",
    keywords: ["codex", "direct", "models", "sync", "同步模型"],
    async onSelect({ rpc, openSettings }) {
      const current = await rpc(statusRpc, {});
      if (!current.baseUrl || !current.hasApiKey) {
        openSettings("connection");
        return;
      }
      const result = await rpc(fetchRpc, { revision: current.revision });
      if (result.phase !== "available" && result.error) {
        throw new Error(result.error);
      }
    },
  });

  const removeNotificationOpen = client.onNotificationOpen(({ openSettings }) => {
    openSettings("connection");
  });

  return () => {
    removeNotificationOpen();
    removeCommand();
    removeSettings();
  };
}
