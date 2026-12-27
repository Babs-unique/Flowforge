import { Module } from '@nestjs/common';
import { DependencyService } from './dependency.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';

// DependencyModule groups dependency-evaluation policies used by scheduling.
@Module({
  imports: [PrismaModule],
  providers: [DependencyService],
  exports: [DependencyService],
})
export class DependencyModule {}
