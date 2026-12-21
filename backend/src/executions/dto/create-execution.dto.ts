import { IsObject, ValidateIf } from 'class-validator';
import type { Prisma } from '../../generated/prisma/client.js';

export class CreateExecutionDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsObject()
  input?: Prisma.InputJsonObject;
}
