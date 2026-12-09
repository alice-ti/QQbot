# XAKU

基于 NestJS 的 QQ 机器人，使用 Webhook 接收群聊和私聊消息，通过 DeepSeek 对话和图片理解，并调用联网搜索、MiniMax 语音工具。

## 本地启动

使用 pnpm 和 Node.js `^22.22.3 || ^24.15.0 || >=26.0.0`，建议使用 Node.js 24 LTS `>=24.15.0`。

```bash
pnpm install --frozen-lockfile
cp .env.example .env
```

在 `.env` 中填写 QQ AppID、Secret 和 DeepSeek API Key。需要语音时再填写 MiniMax API Key，模型与音色可独立配置。

```bash
pnpm start:dev
```

## 功能与接口

- QQ 回调地址：`POST /api/bot/webhook`。
- 群里 @ 唤醒后，同群同成员可以在配置的窗口内免 @ 续聊。
- 私聊直接进行文本对话，群聊和私聊历史相互隔离。
- 当前模型接入使用 DeepSeek，模型选择与预算见 [模型规格与供应商接入](./docs/features/agent/models.md)；图片先生成描述，再交给文本 Agent 回复。
- Agent 短回复使用 QQ Markdown，长回复分片为纯文本；超过本轮回复额度时发送 `/MORE` 续看。
- 群聊固定命令：`/TTS 文本`。
- 群聊和私聊均支持 `/HELP` 查看帮助、`/STOP` 停止当前任务与排队消息；群聊停止后结束本人的免 @ 续聊，保留记忆。
- 按配置的用户限额接收消息，超限提示一次；`/STOP` 始终执行停止动作。
- MiniMax 直接生成 MP3，QQ 从音频链接转存后发送语音。
- `POST /api/tts/synthesize` 接收 `{ "text": "你好" }` 并返回 MP3，无需额外的接口访问凭据，按配置限频；服务端使用已有的 `MINIMAX_API_KEY` 调用 MiniMax。

## 构建与验证

```bash
pnpm lint
pnpm build
pnpm test --runInBand
pnpm test:e2e --runInBand
pnpm start:prod
```

开发约束见 [AGENTS.md](./AGENTS.md)，详细配置、业务流程及运维见 [docs](./docs/README.md)。

- [群聊续聊与私聊](./docs/features/bot/conversations.md)
- [Agent 对话](./docs/features/agent/README.md)
- [Agent 配置索引](./docs/features/agent/configuration.md)
- [MiniMax 语音](./docs/features/tts/README.md)
- [QQ 开放平台](https://q.qq.com/)
- [QQ 官方文档](https://bot.q.qq.com/wiki/)
