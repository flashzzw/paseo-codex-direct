# Codex Direct

Paseo 插件：编辑一个直连供应商的 `BASE_URL` 与 `API_KEY`，支持手动获取与可选的后台低频自适应探测模型，并用本机 Codex app-server 运行 Agent。

## 从 Git 安装

```sh
paseo plugin add git:flashzzw/paseo-codex-direct
```

安装后在 Settings → Plugins → Codex Direct 中打开「供应商与模型」设置页。安装时 Paseo 会执行 `npm ci --omit=dev --ignore-scripts` 准备运行时客户端依赖，并直接加载 TypeScript 源码。需要 Paseo 0.18.2 或更新版本。

## 使用

1. 打开 Settings → Plugins → Codex Direct → 供应商与模型。
2. 填写 API 基础地址和密钥，可点击「保存并获取」一步完成保存与模型验证；也可先点击「仅保存」将凭据写入本机，稍后再点击「获取模型」。地址会按 Paseo 的规则自动补齐 `/v1`。
3. 有效非空列表获取成功后，创建 Agent 时选择「Codex · Direct」及模型；也可随时在命令面板执行「Codex Direct：立即同步模型」。
4. 若供应商模型不定时开放，可在设置页开启「自动同步」，让插件在 daemon 后台以低频、带抖动和条件请求的方式自动监听开放状态并在开放后自动启用入口、发送通知。

要补录 `/models` 未返回的 ID，或者编辑、删除、隐藏和恢复模型，请进入 **Model Sync → Codex · Direct → 当前目录**。Model Sync 保存编辑规则，Codex Direct 将应用规则后的目录发布到 Paseo 和 Codex。上游重新开放或目录刷新后，仍会应用这些规则。

Model Sync 中的「立即刷新」会调用 Direct 的上游探测，即使入口暂时不可用也能重试；后台探测仍由 Direct 调度。默认模型在 Model Sync 的模型编辑器中选择，审查模型可单独选择，或跟随默认模型。首次目录包含 `gpt-6.1-sol` 时优先使用它；已有手动选择保持不变，补录模型不代表上游支持该模型。

「获取模型」和后台自动探测也会从 daemon 本机的 Codex 模型缓存（`$CODEX_HOME/models_cache.json`，默认 `~/.codex/models_cache.json`）读取 ID 完全匹配的思考强度档位和默认值。生成 Codex 目录时保留该模型的原生指令和能力字段。Model Sync 从 models.dev 导入的上下文/输入上限、文本/图片输入模态可覆盖对应字段；价格、输出上限、工具和附件标记保留在 Model Sync，不映射成 Codex 不支持的配置。没有原生指令的模型使用最小编码助手指令。

保存凭据修改后状态为「待获取模型」。手动获取失败、站点显式返回空列表或认证失败（`401`/`403`/`404`）会将供应商设为不可用并清空旧模型列表；后台探测对已开放入口提供无损探测与一次瞬时故障防抖（连续两次网络/限流/5xx 失败才禁用）。禁用影响新建和恢复会话，不会停止已经运行的 Agent。

「可用」表示模型目录可访问，实际推理需要供应商支持 Responses API。目录探测只请求 `GET <BASE_URL>/models`。

## 独立 Codex Profile

首次成功获取模型后，插件生成 `$CODEX_HOME/codex-direct.config.toml` 和 `$CODEX_HOME/codex-direct.models.json`。默认目录是 `~/.codex`。现有 `config.toml` 和其他 Profile 的文件由各自的配置入口管理。

- **Codex CLI** 使用 `codex --profile codex-direct`。Codex 在主 `config.toml` 上叠加独立的 Profile。直接从终端启动时，需在该进程的环境中提供 `CODEX_DIRECT_API_KEY`。
- **Paseo** 直接启动本机 Codex app-server，用 `-c` 覆盖同一组渠道配置。支持保留 `codex.exe`、`codex.cmd` 或 Codex 的绝对可执行路径。Codex 继续从相同的 `CODEX_HOME` 加载未被启动参数覆盖的主配置。

两种入口均设置 `model_provider = "OpenAI"`、所选 `model` / `review_model`、`web_search = "live"`、工作区沙箱网络访问、`api_key_model_discovery` / `image_generation` / `goals` 和单会话子线程上限 `1`。渠道使用 Responses API、`<BASE_URL>/models` 和 `x-openai-actor-authorization: local-image-extension`；密钥仍通过 `CODEX_DIRECT_API_KEY` 传递，不写入 Profile 或命令参数。原生目录将所选默认模型排在第一位并使用递增优先级。

旧会话使用的 `codex-direct` Codex 供应商别名继续保留。主配置中的其他供应商定义不会被删除；Codex 对同名供应商采用字段合并，未显式覆盖的字段仍可继承。配置同名供应商的额外请求头等字段时需考虑这一原生合并规则。

## 设置项

### 连接配置
- **BASE_URL**：供应商 API 基础地址，例如 `https://api.example.com/v1`。不要包含 `/models`、`/responses` 或 `/chat/completions`；省略 `/v1` 时会自动补上。只能使用 HTTP(S)，不允许内嵌账号、查询参数或片段。
- **API_KEY**：供应商密钥。已保存时输入框留空表示保持不变；更换 BASE_URL 时必须重新填写，避免把原密钥发送到新地址。保存的密钥不会回显。
- **保存并获取模型**：保存凭据并立即请求 `<BASE_URL>/models`，验证成功后直接启用入口。
- **仅保存连接**：校验并清除旧的模型目录，将入口设为「待获取模型」，暂不发起网络请求。
- **获取模型 / 重新获取**：手动请求 `<BASE_URL>/models`（不受探测时段与冷却限制），成功后启用入口；失败则禁用入口并清空旧列表。

### 自动同步（默认关闭定时探测）
- **自动探测站点开放状态**：默认关闭。开启后由 daemon 后台按低频策略探测 `GET <BASE_URL>/models`，支持 `If-None-Match` / `If-Modified-Since`（`304 Not Modified`）与单飞锁，并在设置页通过实时状态流展示下次探测时间与调度状态。
- **未开放时探测间隔**：支持 `10 / 15（推荐）/ 20 / 30` 分钟，附带 `±15%` 随机抖动与 5 分钟全局最小冷却；遇到 `429`（遵循 `Retry-After`）或 `5xx`/超时自动指数退避（上限 120 分钟）；遇到 `401 / 403 / 404` 或配置冲突自动熔断暂停，直至更新凭据或手动重试恢复。
- **检测到开放后自动放缓**：入口变为可用后自动降频至 `每 30 分钟`、`每 60 分钟（推荐）`、`每 120 分钟`，或选择「停止定时探测（仅 Hook / 手动复查）」在开放期间实现零后台轮询。
- **仅在指定时间段探测**：可选开关，按 daemon 宿主机本地时区设置开始/结束整点（默认 `09:00 – 23:00`，支持跨午夜如 `20:00 – 次日 02:00`）。时段外直接休眠至下次窗口开始，零请求且不影响手动同步。
- **开放时发送通知 / 模型目录变更时通知**：后台发现入口开放（默认开启）或模型目录增删（默认关闭）时发送 Paseo 通知，点击通知直接打开插件设置页。
- **会话启动 / 失败时自动校验**：默认开启。创建或恢复会话前若入口不可用，按 5 分钟冷却规则快速复查一次（5 秒超时）；会话执行失败后静默校验站点是否已关闭，与「仅 Hook 复查」模式形成闭环。

### 模型列表
- 展示已获取的模型并标注默认启动模型，支持复制模型 ID 及在模型较多时按名称筛选。

## 支持范围

- Paseo 0.18.2 及以上。
- daemon 主机上可用的 Codex CLI；实际运行要求供应商支持 Responses API。
- 供应商需提供 OpenAI 兼容的 `GET <BASE_URL>/models`。插件不读取其他供应商配置，也不为每个模型做推理探测。
- 可用性判据仅是模型列表可访问；列表可访问不代表实际推理可用。

## 数据访问与保存位置

- **网络**：手动同步、可选后台定时探测与冷却保护下的 Hook 校验均只向 `<BASE_URL>/models` 发送 `GET` 请求，携带 `Authorization: Bearer <API_KEY>` 和上述 actor 请求头（已开放后台复查时附带条件缓存头）。超时 15 秒（Hook 启动自愈 5 秒），不跟随重定向，响应上限 1 MiB、1000 项。
- **状态文件**：`BASE_URL`、`API_KEY`、自动同步偏好、调度运行态与模型目录保存在 daemon 本机的 `$PASEO_HOME/plugin-data/codex-direct/state.json`。默认 `PASEO_HOME` 为 `~/.paseo`；文件权限为 `0600`，目录权限为 `0700`（POSIX）。
- **Paseo 配置**：地址写入 `codex-direct` 的启动参数，密钥通过该 provider 的 `CODEX_DIRECT_API_KEY` 环境变量传递。目录无变化时跳过配置写入。插件 RPC 状态只返回 `hasApiKey`。
- **本机读取**：读取 `$CODEX_HOME/models_cache.json`（默认 `~/.codex/models_cache.json`）中的模型指令、能力和思考强度档位，不回写该文件。
- 独立管理 `agents.providers.codex-direct`，保留其他 provider。移除插件不会删除已写入的 provider；如需移除入口，先在 Paseo 中禁用 `codex-direct`。

## 实现说明

- 更换地址必须重新填写密钥；不会自动把旧密钥转发到新地址。
- 并发保存使用 revision 检查；其他窗口的旧配置不能覆盖新的配置。用户主动保存或手动获取会立即中断进行中的后台探测，不阻塞操作。
- 支持联动的 Model Sync 版本以保存的规则为准。缺少联动接口时，Codex Direct 会继续从上游获取目录，并沿用三方合并保留既有的 Paseo 模型调整。
- 两个插件配套升级时先更新 Model Sync，再更新 Direct。目录解析优先使用 `model-sync.resolve-codex-direct-catalog-v2`，仅在方法不存在时回退 v1；旧接口仍可传递模型列表，但独立审查模型和能力字段需两端均支持新契约。

## 本地开发

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
paseo plugin install /absolute/path/to/paseo-codex-direct
```

修改后先通过检查，再运行 `paseo plugin reload codex-direct`。无需重启 daemon。

测试使用本机 HTTP 服务与内存配置端口，覆盖目录发现、条件请求与分级状态分类、自适应调度与跨午夜时段、本机连接校验、凭据保护、滞回防抖、熔断恢复、并发保存与状态持久化。

## 许可

MIT，版权人 flashzzw。运行时与开发依赖中的 Paseo SDK（`@getpaseo/*`）使用 Apache-2.0 许可。
