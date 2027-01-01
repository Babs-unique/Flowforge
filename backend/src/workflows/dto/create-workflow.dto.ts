import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

export class CreateWorkflowDto {
  @ApiProperty({
    description: 'Workflow name; trimmed.',
    example: 'Order Processing',
    minLength: 2,
    maxLength: 255,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  name!: string;

  @ApiPropertyOptional({
    type: 'string',
    description: 'Optional workflow description; trimmed.',
    example: 'Processes incoming customer orders.',
    maxLength: 10_000,
    nullable: true,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @ValidateIf((_, value) => value !== undefined)
  @IsOptional()
  @IsString()
  @MaxLength(10_000)
  description?: string | null;
}
