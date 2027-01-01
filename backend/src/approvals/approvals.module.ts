import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AuthModule } from '../auth/auth.module.js';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { ApprovalsController } from './controllers/approvals.controller.js';
import { ApprovalsService } from './services/approvals.service.js';

@Module({
  imports: [
    JwtModule.register({}),
    AuthModule,
    OrganizationsModule,
    PrismaModule,
  ],
  controllers: [ApprovalsController],
  providers: [ApprovalsService],
})
export class ApprovalsModule {}
