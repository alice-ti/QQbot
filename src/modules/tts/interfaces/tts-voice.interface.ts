export interface TtsVoice {
  voiceId: string;
  name?: string;
  descriptions: string[];
  type: 'system' | 'voice_cloning' | 'voice_generation';
}
