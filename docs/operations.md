# 操作指南（自用）

## 运行环境

构建、测试和运行统一使用 Node.js `^22.22.3 || ^24.15.0 || >=26.0.0`，建议 Node.js 24 LTS `>=24.15.0`。最低版本要求与锁定的 NestJS、构建及静态检查依赖保持一致；部署前使用 `node --version` 确认版本，并通过 pnpm 安装依赖。

## 环境配置

环境变量示例见根目录 [`.env.example`](../.env.example)。`.env` 保存 QQ、当前模型供应商、MiniMax、Tavily 的密钥。非敏感配置及当前默认值统一以 [`configuration.ts`](../src/config/configuration.ts) 为准；修改配置后重新构建并重启。Agent、近期记忆和历史档案的配置职责见 [Agent 配置索引](./features/agent/configuration.md)。语音见 [TTS 文档](./features/tts/README.md)，图片理解见 [Vision 文档](./features/vision/README.md)，群聊权限和免 @ 续聊见 [对话文档](./features/bot/conversations.md)。

模型选择、规格解析、输出预留和上下文预算规则统一见 [模型规格与供应商接入](./features/agent/models.md)。调整当前接入的模型时，先确认其规格来源与配置键；更换供应商还需要核对 provider 注册和配置解析，不能仅凭模型名称推断已经切换。

会话档案保存机器人参与的用户消息与最终回复，群聊档案独立保存 QQ 实际推送的群消息。`search_history` 用 `conversation` 或 `group` 范围按需查询两者；近期上下文和摘要仍保存在内存中。需要积累群内所有成员的新消息时，群主须允许全量接收并订阅 `GROUP_MESSAGE_CREATE`；QQ 公开群接口未提供已确认的批量历史回溯能力，未收到的旧消息无法自动补全。

`history.storageDir` 与 `groupHistory.storageDir` 必须独立且不能互相包含。相对路径以运行入口目录的父级为基准，通过模块位置定位，不受 PM2 的工作目录影响。以下以两个目录分别配置为 `qq-bot-data/history` 和 `qq-bot-data/group-history`、构建后的 `dist` 部署为 `qq-bot` 为例，首次写入后形成：

```text
部署目录/
├── qq-bot/
│   ├── main.js
│   └── modules/
└── qq-bot-data/
    ├── history/
    │   └── <会话哈希>.json
    └── group-history/
        └── <应用与群哈希>.json
```

使用上述目录配置时，在项目内运行 `src/main.ts` 或 `dist/main.js` 都会将档案写到项目根目录的 `qq-bot-data/` 下。其他相对路径按同一基准解析，绝对路径直接使用。部署时将档案目录置于可写的持久化存储上，重启后继续使用同一路径；不要放入 `/uploads`、静态资源目录或其他公网下载路径。档案适用于单进程，目录权限应限应用运行用户访问，备份按配置的保留和容量策略管理。配置项见 [Agent 配置索引](./features/agent/configuration.md)，查询和清理语义见 [记忆与历史检索](./features/agent/memory.md)。`/NEW`、`/CLEAR` 只重置当前会话，群档案独立保留。该能力不需要新增环境变量或外部数据库。

已有部署中旧的工作目录下 `data/history` 不会自动迁移。需要保留旧档案时，可在停服后将其复制或移动到新目录，或者将 `history.storageDir` 设置为旧档案目录的绝对路径，再重新构建并启动服务。

语音由 MiniMax 生成 MP3 链接并交给 QQ 转存，部署服务器无需音频转换工具、本地音频目录或 Python 下载环境。调整配置后重新构建并重启应用；`.env` 不提交到仓库。

`POST /api/tts/synthesize` 无需额外的接口访问凭据，服务端使用已有的 `MINIMAX_API_KEY` 调用 MiniMax，调用方不需要发送该密钥。未配置 MiniMax 密钥时返回 503；接口使用配置的共享限额，超限返回 429 和 `Retry-After`。通过 HTTPS 调用，配置与示例见 [TTS 文档](./features/tts/README.md)。

QQ 普通消息按配置的用户限额接收，停止命令始终有效；相关配置位于 `qq.userRateLimitMax` 和 `qq.userRateLimitWindowMs`，规则见 [对话文档](./features/bot/conversations.md)。这些计数仅保存在单个进程中。

## `Nginx` 配置

```nginx
# 安装Nginx
yum install -y nginx

# 启动Nginx
systemctl start nginx

# 设置Nginx开机自启
systemctl enable nginx

# 检查Nginx状态
systemctl status nginx
```

## `pm2` 常用命令

```bash
# 重启指定的应用（通过应用名称）
pm2 restart app-name

# 重启指定的应用（通过进程ID）
pm2 restart 0

# 使用 PM2 启动dist目录下的应用
pm2 start dist/main.js --name "nestjs-app"
```
