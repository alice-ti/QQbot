# 图片理解

## 适用范围

QQ 群聊和私聊事件中的图片附件。`BotMessageParserService` 提取 `attachments` 中的 HTTPS 图片地址，图片理解 provider 先生成描述和 OCR 结果，再交给 `AgentService` 生成最终回复。

## 配置

当前 `IMAGE_UNDERSTANDING_PROVIDER` 绑定 `DeepSeekVisionProvider`，使用以下凭据：

```dotenv
DEEPSEEK_API_KEY=your-api-key
```

当前适配器在创建时读取 `deepseek.baseUrl`、`deepseek.model` 和 `deepseek.timeoutMs`，与文本对话及摘要共用配置键；具体配置值以 [configuration.ts](../../../src/config/configuration.ts) 为准。图片请求由独立 provider 执行，使用自身的请求参数，不消费文本 Agent 的 `AgentModelProfile` 或上下文裁剪流程。文本模型规格和预算边界见 [模型规格与预算](../agent/models.md)。

图片地址只在当前消息处理期间使用，不写入会话历史；单条消息最多处理 4 张图片。图片描述作为文本参考进入本轮对话，后续记忆保存范围见 [Agent 记忆与上下文](../agent/memory.md)。

## 安全与失败行为

只接受 HTTPS 图片地址，不记录图片 URL、请求正文或鉴权信息。图片理解发生普通失败时记录脱敏后的 HTTP 状态、错误码和服务商短消息，Agent 使用不可用提示替代图片描述，再继续处理当前输入；纯图片消息也遵循这条路径，不能推测未识别的图片内容。后续文本请求失败时使用 Agent 的通用失败回复，不会阻止 Webhook ACK 或导致 Nest 进程退出。群聊图片遵循现有 @ 唤醒和免 @ 续聊规则。

图片请求原生接收任务取消信号；用户停止或任务超时时中断 HTTP 请求，并保留取消原因向上返回。取消不会转换为普通图片失败，也不会使用迟到结果继续调用 Agent。
