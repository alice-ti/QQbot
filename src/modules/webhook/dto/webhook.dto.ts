import {
  IsDefined,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  ValidateIf,
} from 'class-validator';

export enum WebhookOp {
  Dispatch = 0,
  CallbackAck = 12,
  Validation = 13,
}

export class WebhookPayloadDto {
  @IsInt()
  @IsIn([WebhookOp.Dispatch, WebhookOp.Validation])
  op: WebhookOp.Dispatch | WebhookOp.Validation;

  @IsDefined()
  @IsObject()
  d: Record<string, unknown>;

  @ValidateIf((payload: WebhookPayloadDto) => payload.op === WebhookOp.Dispatch)
  @IsString()
  @IsNotEmpty()
  t?: string;

  @IsOptional()
  @IsString()
  id?: string;
}

export class WebhookValidationDto {
  @IsString()
  @IsNotEmpty()
  plain_token: string;

  @IsString()
  @IsNotEmpty()
  event_ts: string;
}

export interface WebhookAck {
  op: WebhookOp.CallbackAck;
}
