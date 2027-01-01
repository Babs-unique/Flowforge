import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsString, MaxLength, MinLength } from 'class-validator';

export class LoginDto {
  @ApiProperty({
    description: 'Account email; trimmed and normalized to lowercase.',
    example: 'owner@example.test',
    maxLength: 320,
    format: 'email',
  })
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @IsEmail()
  @MaxLength(320)
  email!: string;

  @ApiProperty({
    description: 'Account password.',
    example: 'FlowForge123!',
    minLength: 1,
    maxLength: 128,
    format: 'password',
  })
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  password!: string;
}
