import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { PROVIDER_ID, fetchRpc, saveRpc, statusRpc } from "./shared/contracts";
import { DirectService } from "./server/service";
import { FileStore } from "./server/store";

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const service = new DirectService(new FileStore(join(home, "plugin-data", "codex-direct", "state.json")));
  server.handle(statusRpc, async (_input, { paseo }) => service.status(paseo.config));
  server.handle(saveRpc, async (input, { paseo }) => service.save(input, paseo.config));
  server.handle(fetchRpc, async (input, { paseo }) => service.fetch(input.revision, paseo.config));
  server.addHook("agent.create.before", async ({ request }, { paseo }) => {
    if (request.config.provider === PROVIDER_ID) await service.assertAvailable(paseo.config, request.config.model);
  });
  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.provider === PROVIDER_ID && request.purpose === "interactive" && request.reason === "resume") {
      await service.assertAvailable(paseo.config);
    }
  });
  return async () => { await service.close(); };
}
