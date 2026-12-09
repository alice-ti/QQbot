# TTS

- 源码：`src/modules/tts/`
- 提供方：MiniMax 同步语音合成 API，`POST /v1/t2a_v2`。
- 输出：非流式、单声道 MP3，32 kHz 采样率、128 kbps 码率。

## 配置

```dotenv
MINIMAX_API_KEY=your-minimax-api-key
```

服务端调用 MiniMax 时通过 Bearer header 发送 `MINIMAX_API_KEY`。MiniMax 地址、语音模型、音色、请求超时和音色缓存期限位于 [configuration.ts](../../../src/config/configuration.ts) 的 `tts` 配置中。应用会按需调用 MiniMax `POST /v1/get_voice` 获取当前账号可用音色，缓存期限由 `tts.voiceCatalogTtlMs` 控制。没有密钥时应用仍可启动，调用语音功能返回明确的不可用提示，不影响 Agent 文本对话。语音模型与文本回答模型分别配置，后者见 [Agent 模型规格与预算](../agent/models.md)。HTTP 下载接口无需额外的接口访问凭据，调用方不需要发送 MiniMax 密钥。

## 群聊语音

`/TTS 要朗读的内容` 和 Agent 的 `text_to_speech` 工具调用同一个语音链路：

1. MiniMax 使用 `stream: false`、`output_format: url` 和 `audio_setting.format: mp3` 返回临时音频链接。
2. 检查业务状态码为 0、音频状态为 2，并确认 URL 有效。
3. 将链接传给 QQ 群媒体接口 `/v2/groups/{group_openid}/files`，使用 `file_type: 3`、`srv_send_msg: false`。
4. 使用返回的 `file_info` 发送 `msg_type: 7`，绑定当前消息的 `msg_id`。

QQ 群媒体接口支持 MP3，平台负责下载与转存。MiniMax 链接有效期为 24 小时，生成后立即交给 QQ，不缓存链接，不落地音频文件。该流程不依赖本地编码程序或公开的音频静态资源地址。

Agent 工具最多接受 500 个字符。调用 `text_to_speech` 时可以传入 `voice`，支持官方音色 ID、官方名称或自然描述，例如“男生老年音色”；服务端会优先匹配完整的音色 ID/名称，再按中文或完整英文性别词、年龄描述匹配，并排除与请求性别相反或性别含混的候选，然后调用 MiniMax。同一轮语音及后续文字使用递增的 `msg_seq`。语音功能目前用于群聊，私聊保持文本对话。

`/TTS` 缺少文本时返回用法；配置、生成或上传失败时返回文字提示。Agent 工具失败会作为工具结果交给模型处理，不报告虚假的发送成功。

音色查询与语音合成直接接收任务的原生取消信号，传给 MiniMax HTTP 请求。用户停止或任务超时时，取消原因保持原样向上返回，不转为网关错误或额外失败回复；取消后的音色响应不写入缓存，迟到音频不继续上传和发送。

## HTTP 接口

- `GET /api/tts/test`：保留连通性检查。
- `POST /api/tts/synthesize`：无需额外访问凭据，接收 JSON `{ "text": "你好" }`，返回 HTTP 200、`audio/mpeg` 和下载文件名 `speech.mp3`。
- 请求共享一个接口额度，由 `tts.httpRateLimitMax` 和 `tts.httpRateLimitWindowMs` 控制次数和窗口；超限返回 429 和 `Retry-After`（秒）。限额不依赖调用方 IP 或 `X-Forwarded-For`，防止伪造地址绕过。参数错误和合成失败也计入额度。
- 请求文本必须非空，长度小于 10000 个字符；错误参数返回 400。
- 未配置 MiniMax 密钥返回 503；MiniMax 请求失败、业务失败或返回无效音频时返回 502。

HTTP 限额当前取值见 [configuration.ts](../../../src/config/configuration.ts)：`tts.httpRateLimitMax` 表示窗口内允许的请求次数，`tts.httpRateLimitWindowMs` 表示窗口毫秒数，均必须为正安全整数。修改后重新构建并重启。当前限流计数保存在进程内，重启会清零；多实例部署需使用共享限流存储或网关统一限制。

调用示例（服务端已配置 `MINIMAX_API_KEY`）：

```bash
curl -X POST https://bot.example.com/api/tts/synthesize \
  -H 'Content-Type: application/json' \
  -d '{"text":"你好"}' \
  --output speech.mp3
```

下载接口请求 `output_format: hex`，严格校验 hex 后在内存中解码为 MP3。接口路径、JSON 请求及 MP3 响应格式保留，调用方需要处理限流时的 429 和未配置 MiniMax 密钥时的 503 响应。

## 迁移与验证

旧的 Ollama、漫画模块及其 API、命令、工具、脚本已经删除。旧的 Azure 语音实现、本地转换和测试音频发送代码也已删除。环境配置移除 `OLLAMA_URL`、`JMCOMIC_URL`、`AZURE_TTS_KEY`、`AZURE_TTS_REGION`、`AUDIO_TEMP_DIR`、`NGROK_PATH` 和 `FFMPEG_PATH`，改用上述 MiniMax 配置。

部署时更新依赖、填写 `MINIMAX_API_KEY` 后重新构建并重启，通过 HTTPS 调用 HTTP 下载接口。自动化测试 mock MiniMax 和 QQ，覆盖 MP3 解码、失败响应、媒体上传、请求校验、限流和消息序号；真实音色、账户权限及 QQ 转存需使用自己的账户联调。

官方依据：[MiniMax 同步语音合成](https://platform.minimax.cn/docs/api-reference/speech-t2a-http)、[MiniMax 系统音色](https://platform.minimax.cn/docs/faq/system-voice-id)、[QQ 群聊富媒体上传](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_files.post.html)。
