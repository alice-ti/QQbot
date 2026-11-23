# 图片理解

## 适用范围

QQ 群聊和私聊事件中的图片附件。`BotEventService` 提取 `attachments` 中的 HTTPS 图片地址，图片理解 provider 先生成描述和 OCR 结果，再交给现有 `AgentService` 生成最终回复。

## 配置

图片理解与文本 Agent 共用以下配置：

```dotenv
DEEPSEEK_API_KEY=your-api-key
DEEPSEEK_BASE_URL=https://api.deepseek.com
DEEPSEEK_MODEL=deepseek-flash
DEEPSEEK_TIMEOUT_MS=30000
```

不新增图片专用密钥或模型变量。图片地址只在当前消息处理期间使用，不写入会话历史；单条消息最多处理 4 张图片。

## 安全与失败行为

只接受 HTTPS 图片地址，不记录图片 URL、请求正文或鉴权信息。图片理解失败时沿用 Agent 的通用失败回复，不会阻止 Webhook ACK 或导致 Nest 进程退出。群聊图片遵循现有 @ 唤醒和免 @ 续聊规则。
