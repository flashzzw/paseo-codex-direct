import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { URL } from "node:url";
import { z } from "zod";

const PASEO_COMPAT_VERSION = "0.18.2";
const CONNECT_TIMEOUT_MS = 5_000;
const CREDENTIAL_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const WINDOWS_PIPE_PREFIX = "\\\\.\\pipe\\";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "[::]"]);

const instanceSchema = z.object({
  pid: z.number().int().positive(),
  startedAt: z.string(),
  listen: z.string().min(1),
  serverId: z.string().min(1),
});

type DaemonInstance = z.output<typeof instanceSchema>;

export class LocalConnectionError extends Error {}

async function readDaemonLock(lockPath: string): Promise<DaemonInstance> {
  return instanceSchema.parse(JSON.parse(await readFile(lockPath, "utf8")));
}

function isLocalWindowsPipe(target: string): boolean {
  const socketPath = target.startsWith("pipe://") ? target.slice("pipe://".length) : target;
  return socketPath.startsWith(WINDOWS_PIPE_PREFIX)
    && socketPath.length > WINDOWS_PIPE_PREFIX.length
    && !socketPath.includes("\0");
}

/** Validates that a daemon listen target is strictly local before handing it local credentials. */
export function localConnectionTarget(listen: string): string {
  if (!listen || /[\r\n\0]/.test(listen)) {
    throw new LocalConnectionError("本地 Paseo 监听地址无效。");
  }
  if (isLocalWindowsPipe(listen)) return listen;
  if (listen.startsWith("unix:///")) return listen;
  if (listen.startsWith("/")) return `unix://${listen}`;

  let url: URL;
  try {
    url = new URL(`http://${listen.replace(/^tcp:\/\//, "")}`);
  } catch {
    throw new LocalConnectionError("本地 Paseo 监听地址格式无效。");
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash || !url.port) {
    throw new LocalConnectionError("本地 Paseo 监听地址格式无效。");
  }
  if (!LOCAL_HOSTS.has(url.hostname)) {
    throw new LocalConnectionError("拒绝将本地凭据发送到非本机 Paseo 地址。");
  }
  const host = url.hostname === "0.0.0.0" ? "127.0.0.1" : url.hostname === "[::]" ? "[::1]" : url.hostname;
  return `${host}:${url.port}`;
}

/** Short-lived local SDK connection used only when a background sync needs to patch Paseo config. */
export async function withLocalPaseo<T>(
  home: string,
  work: (paseo: PaseoApi, client: ReturnType<typeof createHostClient>) => Promise<T>,
): Promise<T> {
  let client: ReturnType<typeof createHostClient> | undefined;
  try {
    const lockPath = join(home, "paseo.pid");
    const instance = await readDaemonLock(lockPath);
    const target = localConnectionTarget(instance.listen);
    const credential = (await readFile(join(home, "local-credential"), "utf8")).trim();
    if (!CREDENTIAL_PATTERN.test(credential)) {
      throw new LocalConnectionError("本地 Paseo 凭据格式无效。");
    }

    client = createHostClient(target, {
      clientId: `codex-direct-${randomUUID()}`,
      clientType: "cli",
      appVersion: PASEO_COMPAT_VERSION,
      localCredential: () => credential,
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
      reconnect: { enabled: false },
      suppressSendErrors: true,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    });
    await client.connect();

    const current = await readDaemonLock(lockPath);
    if (
      current.pid !== instance.pid ||
      current.startedAt !== instance.startedAt ||
      current.listen !== instance.listen ||
      current.serverId !== instance.serverId ||
      (await client.listHosts()).self.serverId !== instance.serverId
    ) {
      throw new LocalConnectionError("本地 Paseo daemon 实例已切换。");
    }
  } catch (error) {
    await client?.close().catch(() => undefined);
    if (error instanceof LocalConnectionError) throw error;
    throw new LocalConnectionError("无法连接本地 Paseo daemon。");
  }

  try {
    return await work(createPaseoApi(client), client);
  } finally {
    await client.close().catch(() => undefined);
  }
}
