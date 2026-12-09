# 图片理解

## 适用范围

QQ 群聊和私聊事件中的图片附件。`BotEventService` 提取 `attachments` 中的 HTTPS 图片地址，图片理解 provider 先生成描述和 OCR 结果，再交给现有 `AgentService` 生成最终回复。

## 配置

图片理解与文本 Agent 共用以下配置：

```dotenv
DEEPSEEK_API_KEY=your-api-key
```

不新增图片专用密钥或模型变量。非敏感的 DeepSeek 地址、模型和超时位于 `src/config/configuration.ts` 的 `deepseek` 配置中，默认模型为 `deepseek-v4-pro`，与文本对话及会话摘要共用。图片地址只在当前消息处理期间使用，不写入会话历史；单条消息最多处理 4 张图片。

## 安全与失败行为

只接受 HTTPS 图片地址，不记录图片 URL、请求正文或鉴权信息。图片理解失败时记录脱敏后的 HTTP 状态、错误码和服务商短消息；如果用户同时发送了文字，Agent 会忽略不可用的图片参考并继续处理文字，不会因为视觉接口失败而丢弃整条文字请求。图片和文字都无法继续处理时仍使用 Agent 的通用失败回复，不会阻止 Webhook ACK 或导致 Nest 进程退出。群聊图片遵循现有 @ 唤醒和免 @ 续聊规则。

图片请求原生接收任务取消信号；用户停止或任务超时时中断 HTTP 请求，并保留取消原因向上返回。取消不会转换为普通图片失败，也不会使用迟到结果继续调用 Agent。
