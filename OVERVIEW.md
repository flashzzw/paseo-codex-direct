# Codex Direct

在 Paseo 中配置 Codex 直连供应商，手动获取可用模型。

在插件设置里填写 BASE_URL 与 API_KEY，可点击「保存并获取」一步完成验证，或先保存连接再手动点击「获取模型」。成功后，新建 Agent 时可选择 Codex · Direct；失败会清空旧列表并禁用该入口。

模型列表可访问是本插件的可用性判据，实际调用要求供应商支持 Responses API。不会自动轮询或执行推理探测。

需要 Paseo 0.18.2 或更新版本，以及 daemon 主机上可用的 Codex CLI。凭据保存在 daemon 本机，并通过 Paseo provider 环境变量提供给 Codex。
