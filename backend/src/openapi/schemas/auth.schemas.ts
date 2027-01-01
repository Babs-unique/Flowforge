import { ApiProperty } from '@nestjs/swagger';

export class PublicUserDto {
  @ApiProperty({
    format: 'uuid',
    example: '0d8f1f9a-6b8e-4c7f-9a1d-2b3c4d5e6f70',
  })
  id!: string;

  @ApiProperty({ example: 'owner@example.test' })
  email!: string;

  @ApiProperty({
    type: 'string', nullable: true, example: 'Owner Example' })
  name!: string | null;
}
