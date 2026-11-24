export default () => ({
  app: {
    port: 3000,
    host: '0.0.0.0',
  },
  qq: {
    appId: process.env.QQ_APPID ?? '',
    secret: process.env.QQ_SECRET ?? '',
    groupFollowUpMs: 120_000,
    maxActiveMembers: 1_000,
    apiTimeoutMs: 15_000,
    uploadTimeoutMs: 30_000,
  },
  agent: {
    maxToolRounds: 4,
    contextTokenBudget: 8_000,
    outputTokenLimit: 2_048,
    summaryTokenLimit: 1_000,
    summaryTriggerRatio: 0.8,
  },
  memory: {
    maxMessages: 200,
    maxSessions: 1_000,
    idleTimeoutMs: 30 * 60 * 1_000,
  },
  deepseek: {
    apiKey: process.env.DEEPSEEK_API_KEY ?? '',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    timeoutMs: 30_000,
  },
  tts: {
    apiKey: process.env.MINIMAX_API_KEY ?? '',
    baseUrl: 'https://api.minimax.cn',
    model: 'speech-2.8-turbo',
    voiceId: 'female-shaonv',
    timeoutMs: 30_000,
    voiceCatalogTtlMs: 60 * 60 * 1_000,
  },
  search: {
    enabled: true,
    provider: 'tavily',
    fallbackProvider: 'deepseek',
    maxResults: 5,
    maxQueryLength: 200,
    tavily: {
      apiKey: process.env.TAVILY_API_KEY ?? '',
      baseUrl: 'https://api.tavily.com',
      searchDepth: 'basic',
      timeoutMs: 8_000,
    },
    deepseek: {
      baseUrl: 'https://api.deepseek.com',
      timeoutMs: 8_000,
    },
  },
});
