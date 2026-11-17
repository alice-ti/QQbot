import { Type } from 'class-transformer';
import {
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';

export class GroupMessageAuthorDto {
  @IsOptional()
  @IsString()
  member_openid?: string;

  @IsOptional()
  @IsString()
  user_openid?: string;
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
  @IsObject()
  @ValidateNested()
  @Type(() => GroupMessageAuthorDto)
  author?: GroupMessageAuthorDto;
}
