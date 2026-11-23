# XAKU

基于 NestJS 的 QQ 机器人，使用 Webhook 接收群聊和私聊消息，通过 DeepSeek 对话和图片理解，并调用音乐搜索、MiniMax 语音工具。

## 本地启动

使用 pnpm 和满足当前依赖要求的 Node.js，建议使用 Node.js 24 LTS。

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
- 群里 @ 唤醒后，同群同成员可以短时间免 @ 续聊；默认空闲 2 分钟后结束。
- 私聊直接进行文本对话，群聊和私聊历史相互隔离。
- 群聊和私聊支持图片理解，图片先由 `deepseek-flash` 生成描述，再交给文本 Agent 回复。
- Agent 文本回复使用 QQ Markdown 消息格式，保留标题、列表、强调和代码块等 Markdown 文案结构。
- 群聊固定命令：`/TTS 文本`、`/SONG 歌名`。
- MiniMax 直接生成 MP3，QQ 从音频链接转存后发送语音。
- `POST /api/tts/synthesize` 接收 `{ "text": "你好" }` 并返回 MP3。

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
- [DeepSeek Agent](./docs/features/agent/README.md)
- [MiniMax 语音](./docs/features/tts/README.md)
- [QQ 开放平台](https://q.qq.com/)
- [QQ 官方文档](https://bot.q.qq.com/wiki/)
