import { Test, TestingModule } from '@nestjs/testing';
import { BotService } from './bot.service.js';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { TtsService } from '../../tts/tts.service.js';
import { MusicService } from '../../music/music.service.js';
import { of } from 'rxjs';

describe('BotService', () => {
  let service: BotService;
  let calls: { url: string; body: unknown; options: unknown }[];

  beforeEach(async () => {
    calls = [];
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BotService,
        {
          provide: TtsService,
          useValue: {
            createAudioUrl: async () => 'https://audio.example.com/speech.mp3',
          },
        },
        { provide: MusicService, useValue: {} },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              ({
                'qq.appId': 'test-app',
                'qq.secret': 'test-secret',
                'qq.apiTimeoutMs': 15_000,
                'qq.uploadTimeoutMs': 30_000,
              })[key],
          },
        },
        {
          provide: HttpService,
          useValue: {
            post: (url: string, body: unknown, options: unknown) => {
              calls.push({ url, body, options });
              return of({
                data: url.endsWith('getAppAccessToken')
                  ? { access_token: 'test-access-token', expires_in: '7200' }
                  : url.endsWith('/files')
                    ? { file_info: 'qq-audio-file-info' }
                    : { id: 'reply-1', timestamp: '2026-01-01T00:00:00Z' },
              });
            },
            get: (url: string, options: unknown) => {
              calls.push({ url, body: undefined, options });
              return of({ data: { content: 'quoted message' } });
            },
          },
        },
      ],
    }).compile();

    service = module.get<BotService>(BotService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('routes group and private replies to separate endpoints using the same token', async () => {
    const message = { content: 'hello', msg_type: 0, msg_id: 'message-1' };
    await service.sendMessage('group-1', message);
    await service.sendPrivateMessage('user-1', message);

    expect(calls.map((call) => call.url)).toEqual([
      'https://bots.qq.com/app/getAppAccessToken',
      'https://api.sgroup.qq.com/v2/groups/group-1/messages',
      'https://api.sgroup.qq.com/v2/users/user-1/messages',
    ]);
    expect(calls[0].options).toEqual({ timeout: 15_000 });
    for (const call of calls.slice(1)) {
      expect(call.body).toEqual(message);
      expect(call.options).toEqual({
        timeout: 15_000,
        headers: { Authorization: 'QQBot test-access-token' },
      });
    }
  });

  it('reads quoted group message content through the group message endpoint', async () => {
    await expect(
      service.getGroupMessageContent('group with spaces', 'message/1'),
    ).resolves.toBe('quoted message');

    expect(calls.map((call) => call.url)).toEqual([
      'https://bots.qq.com/app/getAppAccessToken',
      'https://api.sgroup.qq.com/v2/groups/group%20with%20spaces/messages/message%2F1',
    ]);
    expect(calls[1].options).toEqual({
      timeout: 15_000,
      headers: { Authorization: 'QQBot test-access-token' },
    });
  });

  it('lets QQ download the MiniMax audio URL and sends voice using returned file info', async () => {
    await service.sendTTSMessage('group-1', {
      content: 'hello',
      msg_type: 7,
      msg_id: 'message-1',
      msg_seq: 2,
    });
    expect(calls.map((call) => call.url)).toEqual([
      'https://bots.qq.com/app/getAppAccessToken',
      'https://api.sgroup.qq.com/v2/groups/group-1/files',
      'https://api.sgroup.qq.com/v2/groups/group-1/messages',
    ]);
    expect(calls[1].body).toEqual({
      file_type: 3,
      url: 'https://audio.example.com/speech.mp3',
      srv_send_msg: false,
    });
    expect(calls[2].body).toEqual({
      msg_type: 7,
      content: 'hello',
      msg_id: 'message-1',
      msg_seq: 2,
      media: { file_info: 'qq-audio-file-info' },
    });
  });
});
