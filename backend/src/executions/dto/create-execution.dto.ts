import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsObject, ValidateIf } from 'class-validator';
import type { Prisma } from '../../generated/prisma/client.js';

export class CreateExecutionDto {
  @ApiPropertyOptional({
    description: 'Optional JSON object input stored on the workflow execution.',
    type: 'object',
    additionalProperties: true,
    example: { orderId: 'order-001', customerId: 'customer-001' },
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsObject()
  input?: Prisma.InputJsonObject;
}
