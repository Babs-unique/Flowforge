import { ApiProperty } from '@nestjs/swagger';
import { IsEnum } from 'class-validator';
import { OrganizationRole } from '../../generated/prisma/client.js';

export class ChangeMemberRoleDto {
  @ApiProperty({
    enum: OrganizationRole,
    example: OrganizationRole.ADMIN,
    description:
      'Target role. OWNER can assign any role; ADMIN can assign MEMBER or ADMIN only and cannot manage owners/admins.',
  })
  @IsEnum(OrganizationRole)
  role!: OrganizationRole;
}
