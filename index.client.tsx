import type { PluginClientContext } from "@getpaseo/plugin/client";
import { DirectSettings } from "./client/settings";

export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({ id: "connection", title: "供应商与模型", icon: "Cable", Component: DirectSettings });
}
