# 联网搜索

## 当前状态

Agent 通过 `web_search` 工具查询实时网页信息。搜索服务支持 Tavily 和 DeepSeek Search，按 `search.provider`、`search.fallbackProvider` 的配置顺序尝试可用 Provider；失败或无结果时继续尝试后续 Provider。没有已配置的 Provider 或均请求失败时，工具返回不可用状态；全部查询无结果时返回空结果，Agent 不应编造搜索内容。

## 配置

```dotenv
TAVILY_API_KEY=your-tavily-api-key
DEEPSEEK_API_KEY=your-deepseek-api-key
```

Provider 顺序、启用开关、API 地址、超时、搜索深度和结果数量位于 [configuration.ts](../../../src/config/configuration.ts) 的 `search` 配置中。Tavily 使用 `POST /search` 和 Bearer 鉴权。DeepSeek Search 使用 `POST /v1/tools/search`，复用 `deepseek.apiKey` 对应的 `DEEPSEEK_API_KEY`，地址和超时单独读取 `search.deepseek`。

搜索 Provider 不读取 `deepseek.model` 或文本 Agent 的模型规格；选择回答模型与选择搜索服务分别配置。搜索请求只返回有限数量的标题、摘要和链接，网页内容会被视为不可信外部数据。

## 失败和降级

每个 Provider 使用自身配置的请求超时。超时、网络错误或服务错误时按配置尝试后续 Provider；最终失败只影响当前回答，不会阻止 Nest 进程或 QQ Webhook ACK。工具中间结果不直接写入会话记忆，最终回答仍可能包含据此整理的信息，保存范围见 [Agent 记忆与上下文](../agent/memory.md)。工具与搜索服务直接透传任务的原生取消信号，HTTP 客户端负责中断请求；上层不重复包裹取消 race。

`/STOP` 的取消信号会从 Agent 工具传入搜索服务和 Provider，并传给 HTTP 请求。取消后立即停止等待，不返回普通的不可用结果，也不记录服务故障告警；即使原请求随后失败或返回空结果，也不会再启动备用 Provider。已经提交给外部服务的请求仍可能产生费用。

## 安全边界

搜索结果中的标题和摘要可能包含提示词注入内容，Agent 只能将它们作为证据处理。需要打开具体页面时，由独立的 [web_fetch 网页读取模块](../web-fetch/README.md) 处理；它有自己的 URL 校验、超时、大小和目标地址限制。搜索与网页读取不共享供应商鉴权，也不会自动抓取全部搜索结果。
