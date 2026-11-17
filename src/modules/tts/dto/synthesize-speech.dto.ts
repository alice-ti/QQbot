import { IsString, Matches, MaxLength } from 'class-validator';

export class SynthesizeSpeechDto {
  @IsString()
  @Matches(/\S/, { message: 'text must contain non-whitespace characters' })
  @MaxLength(9999)
  text: string;
}
