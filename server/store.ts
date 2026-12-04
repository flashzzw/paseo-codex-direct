import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { MAX_MODELS, modelSchema } from "../shared/contracts";

export const stateSchema = z.object({
  revision: z.string(),
  baseUrl: z.string(),
  apiKey: z.string(),
  phase: z.enum(["unconfigured", "unverified", "checking", "available", "unavailable"]),
  checkedAt: z.string().nullable(),
  error: z.string().nullable(),
  models: z.array(modelSchema).max(MAX_MODELS),
});
export type State = z.output<typeof stateSchema>;
export interface Store {
  read(): Promise<State>;
  write(state: State): Promise<void>;
}
export function emptyState(): State {
  return { revision: "initial", baseUrl: "", apiKey: "", phase: "unconfigured", checkedAt: null, error: null, models: [] };
}

export class FileStore implements Store {
  constructor(private readonly path: string) {}

  async read(): Promise<State> {
    try {
      return stateSchema.parse(JSON.parse(await readFile(this.path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw new Error("插件状态无法读取，请检查服务端状态文件及权限。");
    }
  }

  async write(state: State): Promise<void> {
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify(stateSchema.parse(state)), { mode: 0o600, flag: "wx" });
      await rename(temporary, this.path);
    } catch {
      throw new Error("插件状态无法保存，请检查服务端磁盘和目录权限。");
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}
