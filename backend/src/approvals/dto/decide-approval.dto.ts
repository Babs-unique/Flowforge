import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, MaxLength, ValidateIf } from 'class-validator';

export class DecideApprovalDto {
  @ApiPropertyOptional({
    type: 'string',
    description: 'Optional decision comment; trimmed and capped at 2000 characters.',
    example: 'Approved for release.',
    maxLength: 2000,
    nullable: true,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsString()
  @MaxLength(2000)
  comment?: string | null;
}
