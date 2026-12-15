import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  PROVIDER_ID,
  applyModelSyncCatalogRpc,
  catalogRefreshRpc,
  fetchRpc,
  saveRpc,
  statusRpc,
  statusSubscription,
  updateAutoSyncRpc,
} from "./shared/contracts";
import { withLocalPaseo } from "./server/connection";
import { DirectService } from "./server/service";
import { CodexProfile } from "./server/profile";
import { resolveModelSyncCatalog } from "./server/model-sync";
import { FileStore } from "./server/store";

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const service = new DirectService(
    new FileStore(join(home, "plugin-data", "codex-direct", "state.json")),
    {
      profile: new CodexProfile(process.env.CODEX_HOME || join(homedir(), ".codex")),
      resolveModels: (models) => resolveModelSyncCatalog(home, models),
      withBackgroundConfig: (work) => withLocalPaseo(home, (paseo) => work(paseo.config)),
      notify: (input) => server.notifications.send(input),
    },
  );

  server.handle(statusRpc, async (_input, { paseo }) => service.status(paseo.config));
  server.handle(saveRpc, async (input, { paseo }) => service.save(input, paseo.config));
  server.handle(fetchRpc, async (input, { paseo }) => service.fetch(input.revision, paseo.config));
  server.handle(catalogRefreshRpc, async (_input, { paseo }) => {
    const current = await service.status(paseo.config);
    const refreshed = await service.fetch(current.revision, paseo.config);
    return { available: refreshed.phase === "available", error: refreshed.error, models: refreshed.models };
  });
  server.handle(applyModelSyncCatalogRpc, async (_input, { paseo }) => ({ changed: await service.applyModelSyncCatalog(paseo.config) }));
  server.handle(updateAutoSyncRpc, async (input, { paseo }) => service.updateAutoSync(input, paseo.config));
  server.handle(statusSubscription, (_input, { paseo, push, signal }) => {
    service.subscribe(paseo.config, push, signal);
  });

  server.addHook("agent.create.before", async ({ request }, { paseo }) => {
    if (request.config.provider === PROVIDER_ID) {
      await service.assertAvailable(paseo.config, request.config.model, { allowSelfHeal: true });
    }
  });
  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.provider === PROVIDER_ID && request.purpose === "interactive" && request.reason === "resume") {
      await service.assertAvailable(paseo.config, undefined, { allowSelfHeal: true });
    }
  });
  server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    if (agent.provider === PROVIDER_ID && outcome.kind === "failed") {
      await service.verifyAfterTurnFailure(paseo.config);
    }
  });

  service.start();

  return async () => { await service.close(); };
}
