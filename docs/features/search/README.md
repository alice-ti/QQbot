# 联网搜索

## 当前状态

Agent 通过 `web_search` 工具查询实时网页信息。搜索 Provider 按配置顺序执行：默认先调用 Tavily，失败后调用 DeepSeek Search API。两个 Provider 都未配置或均请求失败时，工具会返回不可用状态，Agent 不应编造搜索结果。

## 配置

```dotenv
TAVILY_API_KEY=your-tavily-api-key
DEEPSEEK_API_KEY=your-deepseek-api-key
```

Provider 顺序、启用开关、API 地址、超时、搜索深度和结果数量位于 `src/config/configuration.ts` 的 `search` 配置中。Tavily 使用 `POST /search` 和 Bearer 鉴权。DeepSeek Search 使用 `POST /v1/tools/search`，复用项目已有的 `DEEPSEEK_API_KEY`。搜索请求只返回有限数量的标题、摘要和链接，网页内容会被视为不可信外部数据。

## 失败和降级

单次搜索默认超时 8 秒。Tavily 超时、网络错误或服务错误时会尝试 DeepSeek；最终失败只影响当前回答，不会阻止 Nest 进程或 QQ Webhook ACK。搜索结果不会写入会话记忆。

## 安全边界

搜索结果中的标题和摘要可能包含提示词注入内容，Agent 只能将它们作为证据处理。当前功能只提供搜索，不提供任意 URL 抓取；新增抓取能力时需要单独设计 URL 校验、超时和 SSRF 防护。
