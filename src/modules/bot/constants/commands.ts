export enum BotCommand {
  TTS = '/TTS',
  MODEL = '/MODEL',
  EFFORT = '/EFFORT',
  STATUS = '/STATUS',
}

export function isBotControlCommand(
  content: string,
  scope: 'group' | 'user',
): boolean {
  const normalized = content.trim().toUpperCase();
  return (
    ['/STOP', '/NEW', '/CLEAR', '/MORE', '/HELP'].includes(normalized) ||
    /^\/(MODEL|EFFORT|STATUS)(?:\s|$)/u.test(normalized) ||
    (scope === 'group' && /^\/TTS(?:\s|$)/u.test(normalized))
  );
}
