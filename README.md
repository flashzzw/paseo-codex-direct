# Codex Direct

Paseo 插件：编辑一个直连供应商的 `BASE_URL` 与 `API_KEY`，手动获取模型，并用本机 Codex app-server 运行 Agent。

## 从 Git 安装

```sh
paseo plugin add git:flashzzw/paseo-codex-direct
```

安装后在 Settings → Plugins → Codex Direct 中打开「供应商与模型」设置页。插件没有构建步骤，Paseo 直接从仓库加载 TypeScript 源码。需要 Paseo 0.18.2 或更新版本。

## 使用

1. 打开 Settings → Plugins → Codex Direct → 供应商与模型。
2. 填写 API 基础地址和密钥，可点击「保存并获取」一步完成保存与模型验证；也可先点击「仅保存」将凭据写入本机，稍后再点击「获取模型」。地址会按 Paseo 的规则自动补齐 `/v1`。
3. 插件仅在手动获取模型时向 `<BASE_URL>/models` 发送带 Bearer 认证的 GET 请求。
4. 有效非空列表获取成功后，创建 Agent 时选择「Codex · Direct」及模型。

「获取模型」也会从 daemon 本机的 Codex 模型缓存（`$CODEX_HOME/models_cache.json`，默认 `~/.codex/models_cache.json`）读取思考强度档位和默认值。Paseo 仅为缓存中完整 ID 匹配且有档位数据的模型显示选择器。升级插件后可再次点击「获取模型」，更新已保存的模型目录。

保存修改后状态为「待获取模型」。认证失败、请求超时、空列表、无效 JSON 或无效模型 ID 都会将供应商设为不可用，并清空该入口的旧模型列表。禁用影响新建和恢复会话，不会停止已经运行的 Agent。

「可用」表示模型目录可访问，不代表所有模型都通过了实际推理测试。Codex 的真实请求要求供应商支持 Responses API。插件不发送付费推理探测，也不轮询或自动获取模型。不自动读取 Codex 的 profile 配置，不添加自定义认证请求头。

## 设置项

- **BASE_URL**：供应商 API 基础地址，例如 `https://api.example.com/v1`。不要包含 `/models`、`/responses` 或 `/chat/completions`；省略 `/v1` 时会自动补上。只能使用 HTTP(S)，不允许内嵌账号、查询参数或片段。
- **API_KEY**：供应商密钥。已保存时输入框留空表示保持不变；更换 BASE_URL 时必须重新填写，避免把原密钥发送到新地址。保存的密钥不会回显。
- **保存并获取模型**：保存凭据并立即请求 `<BASE_URL>/models`，验证成功后直接启用入口。
- **仅保存连接**：校验并清除旧的模型目录，将入口设为「待获取模型」，暂不发起网络请求。
- **获取模型 / 重新获取**：手动请求 `<BASE_URL>/models`，成功后启用入口；失败则禁用入口并清空旧列表。
- **模型列表**：展示已获取的模型并标注默认启动模型，支持复制模型 ID 及在模型较多时按名称筛选。

## 支持范围

- Paseo 0.18.2 及以上。
- daemon 主机上可用的 Codex CLI；实际运行要求供应商支持 Responses API。
- 供应商需提供 OpenAI 兼容的 `GET <BASE_URL>/models` 。插件不读取其他供应商配置，也不为每个模型做推理探测。
- 可用性判据仅是模型列表可访问；列表可访问不代表实际推理可用。

## 数据访问与保存位置

- **网络**：仅在点击「获取模型」时向 `<BASE_URL>/models` 发送一次 `GET` 请求，携带 `Authorization: Bearer <API_KEY>`。超时 15 秒，不跟随重定向，响应上限 1 MiB、1000 项。
- **状态文件**：`BASE_URL`、`API_KEY` 和模型目录保存在 daemon 本机的 `$PASEO_HOME/plugin-data/codex-direct/state.json`。默认 `PASEO_HOME` 为 `~/.paseo`；文件权限为 `0600`，目录权限为 `0700`（POSIX）。
- **Paseo 配置**：启用 Codex 时，地址和密钥也会作为 `OPENAI_BASE_URL`、`OPENAI_API_KEY` 写入 daemon 的 provider `env` 配置。插件 RPC 状态只返回 `hasApiKey`，不会返回已保存的密钥。
- **本机读取**：读取 `$CODEX_HOME/models_cache.json`（默认 `~/.codex/models_cache.json`）中的思考强度档位，不回写该文件。
- 独立管理 `agents.providers.codex-direct`，保留其他 provider。移除插件不会删除已写入的 provider；如需移除入口，先在 Paseo 中禁用 `codex-direct`。

## 实现说明

- 更换地址必须重新填写密钥；不会自动把旧密钥转发到新地址。
- 并发保存使用 revision 检查；其他窗口的旧配置不能覆盖新的配置。
- 插件为 Codex 设置显式默认模型启动参数。现有 Model Sync 会将其识别为有配置覆盖的启动命令，不自动猜测模型来源；不要在另一个同步插件中显式指定本入口的来源。

## 本地开发

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
paseo plugin install /absolute/path/to/paseo-codex-direct
```

修改后先通过检查，再运行 `paseo plugin reload codex-direct`。无需重启 daemon。

测试使用本机 HTTP 服务与内存配置端口，覆盖目录发现、凭据保护、失败禁用、并发保存与状态持久化。

## 许可

MIT，版权人 flashzzw。运行时由 Paseo 宿主提供依赖；开发依赖中的 Paseo SDK（`@getpaseo/*`）使用 Apache-2.0 许可。