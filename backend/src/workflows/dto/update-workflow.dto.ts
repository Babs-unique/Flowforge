import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

export class UpdateWorkflowDto {
  @ApiPropertyOptional({
    description: 'Updated workflow name; trimmed.',
    example: 'Order Processing Updated',
    minLength: 2,
    maxLength: 255,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  name?: string;

  @ApiPropertyOptional({
    type: 'string',
    description: 'Updated description; trimmed. Null clears it.',
    example: 'Updated order processing description.',
    maxLength: 10_000,
    nullable: true,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsOptional()
  @IsString()
  @MaxLength(10_000)
  description?: string | null;
}
