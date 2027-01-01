import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { OrganizationRole } from '../../generated/prisma/client.js';
import { PublicUserDto } from './auth.schemas.js';

export class OrganizationDto {
  @ApiProperty({
    format: 'uuid',
    example: '590fcdd7-6e9a-4f7c-94ca-0764d1ed14bb',
  })
  id!: string;

  @ApiProperty({ example: 'Acme Operations' })
  name!: string;

  @ApiProperty({ example: 'acme-operations' })
  slug!: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  updatedAt!: string;

  @ApiPropertyOptional({
    enum: OrganizationRole,
    example: OrganizationRole.OWNER,
    description: 'Caller role; present on list, create, and get responses.',
  })
  role?: OrganizationRole;
}

export class OrganizationMemberDto {
  @ApiProperty({
    format: 'uuid',
    example: 'a2b3c4d5-e6f7-4a8b-9c0d-1e2f3a4b5c6d',
  })
  id!: string;

  @ApiProperty({ enum: OrganizationRole, example: OrganizationRole.ADMIN })
  role!: OrganizationRole;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  updatedAt!: string;

  @ApiProperty({ type: PublicUserDto })
  user!: PublicUserDto;
}

export class MemberRoleResponseDto {
  @ApiProperty({
    format: 'uuid',
    example: 'a2b3c4d5-e6f7-4a8b-9c0d-1e2f3a4b5c6d',
  })
  id!: string;

  @ApiProperty({ enum: OrganizationRole, example: OrganizationRole.MEMBER })
  role!: OrganizationRole;

  @ApiProperty({ type: PublicUserDto })
  user!: PublicUserDto;
}
