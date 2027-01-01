import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AuthModule } from '../auth/auth.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { OrganizationMembershipGuard } from './guards/organization-membership.guard.js';
import { OrganizationsController } from './controllers/organizations.controller.js';
import { OrganizationsService } from './services/organizations.service.js';

// Organization membership is the authorization boundary shared by workflow
// and task routes.
@Module({
  imports: [JwtModule.register({}), PrismaModule, AuthModule],
  controllers: [OrganizationsController],
  providers: [OrganizationsService, OrganizationMembershipGuard],
  exports: [OrganizationsService, OrganizationMembershipGuard],
})
export class OrganizationsModule {}
