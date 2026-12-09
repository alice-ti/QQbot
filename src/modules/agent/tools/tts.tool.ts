import { Injectable, OnModuleInit } from '@nestjs/common';
import type {
  AgentTool,
  AgentToolContext,
  AgentToolResult,
} from '../interfaces/index.js';
import { AgentToolRegistryService } from './agent-tool-registry.service.js';
import { TtsVoiceCatalogService } from '../../tts/tts-voice-catalog.service.js';
import { throwIfAborted } from '../../../common/cancellation.js';
import { invalidToolArguments } from './tool-arguments-validator.js';
import { toolErrorResult } from './tool-error-result.js';

interface TtsArgs {
  text?: string;
  voice?: string;
}

@Injectable()
export class TtsTool implements AgentTool, OnModuleInit {
  readonly definition = {
    name: 'text_to_speech',
    description: '把指定中文文本转换为语音并发送到当前 QQ 群。',
    parameters: {
      type: 'object' as const,
      properties: {
        text: {
          type: 'string' as const,
          minLength: 1,
          maxLength: 500,
          description: '要朗读的文本，建议不超过 500 个字符',
        },
        voice: {
          type: 'string' as const,
          description:
            '可选的 MiniMax 官方音色 ID、名称或自然描述，例如“男生老年音色”；服务端会从当前账号音色目录中匹配。',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
  };

  constructor(
    private readonly registry: AgentToolRegistryService,
    private readonly voiceCatalog: TtsVoiceCatalogService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async execute(
    args: unknown,
    context: AgentToolContext,
  ): Promise<AgentToolResult> {
    throwIfAborted(context.signal);
    const invalid = invalidToolArguments(this.definition, args);
    if (invalid) return invalid;
    const input = (args as TtsArgs | undefined) ?? {};
    const text = input.text?.trim();
    if (!text) {
      return toolErrorResult('INVALID_ARGS', '缺少要转换的文本。');
    }
    if (text.length > 500) {
      return toolErrorResult(
        'INVALID_ARGS',
        '文本过长，请控制在 500 个字符以内。',
      );
    }
    if (!context.sendTts) {
      return toolErrorResult('NOT_AVAILABLE', '当前消息上下文不支持发送语音。');
    }

    let voiceId: string | undefined;
    let voiceName = '默认音色';
    if (input.voice?.trim()) {
      const voice = await this.voiceCatalog.resolveVoice(
        input.voice,
        context.signal,
      );
      throwIfAborted(context.signal);
      if (!voice) {
        return toolErrorResult(
          'INVALID_ARGS',
          '未找到匹配的 MiniMax 音色。请使用官方音色名称、voice ID，或更具体地描述想要的音色。',
        );
      }
      voiceId = voice.voiceId;
      voiceName = voice.name ?? voice.voiceId;
    }

    throwIfAborted(context.signal);
    await context.sendTts(text, voiceId);
    throwIfAborted(context.signal);
    return { content: `语音已使用${voiceName}发送到当前 QQ 群。` };
  }
}
