import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';

export class GroupMessageAuthorDto {
  @IsOptional()
  @IsString()
  id?: string;

  @IsOptional()
  @IsBoolean()
  bot?: boolean;

  @IsOptional()
  @IsString()
  member_openid?: string;

  @IsOptional()
  @IsString()
  user_openid?: string;

  @IsOptional()
  @IsString()
  username?: string;

  @IsOptional()
  @IsString()
  member_nickname?: string;
}

export class GroupMentionDto {
  @IsOptional()
  @IsString()
  id?: string;

  @IsOptional()
  @IsString()
  member_openid?: string;

  @IsOptional()
  @IsBoolean()
  is_you?: boolean;
}

export class MessageAttachmentDto {
  @IsOptional()
  @IsString()
  content_type?: string;

  @IsOptional()
  @IsString()
  url?: string;

  @IsOptional()
  @IsString()
  filename?: string;

  @IsOptional()
  @IsInt()
  width?: number;

  @IsOptional()
  @IsInt()
  height?: number;

  @IsOptional()
  @IsInt()
  size?: number;
}

export class MessageReferenceDto {
  @IsString()
  @IsNotEmpty()
  message_id: string;

  @IsOptional()
  @IsBoolean()
  ignore_get_message_error?: boolean;
}

export class GroupMessageDto {
  @IsString()
  @IsNotEmpty()
  id: string;

  @IsString()
  @IsNotEmpty()
  group_openid: string;

  @IsString()
  content: string;

  @IsOptional()
  @IsString()
  timestamp?: string;

  // Nested message elements are normalized with explicit depth/count limits.
  // Recursive DTO transformation would traverse untrusted nesting beforehand.
  @IsOptional()
  @IsArray()
  msg_elements?: unknown[];

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => GroupMessageAuthorDto)
  author?: GroupMessageAuthorDto;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => GroupMentionDto)
  mentions?: GroupMentionDto[];

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MessageAttachmentDto)
  attachments?: MessageAttachmentDto[];

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => MessageReferenceDto)
  message_reference?: MessageReferenceDto;
}

export class C2cMessageAuthorDto {
  @IsString()
  @IsNotEmpty()
  user_openid: string;

  @IsOptional()
  @IsBoolean()
  bot?: boolean;
}

export class C2cMessageDto {
  @IsString()
  @IsNotEmpty()
  id: string;

  @IsString()
  content: string;

  @IsObject()
  @ValidateNested()
  @Type(() => C2cMessageAuthorDto)
  author: C2cMessageAuthorDto;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MessageAttachmentDto)
  attachments?: MessageAttachmentDto[];

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => MessageReferenceDto)
  message_reference?: MessageReferenceDto;
}
