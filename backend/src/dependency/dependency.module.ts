import { Module } from '@nestjs/common';
import { DependencyService } from './services/dependency.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';

// DependencyModule exports dependency-evaluation policy; SchedulerService uses
// DependencyService to release blocked tasks once all predecessors complete.
@Module({
  imports: [PrismaModule],
  providers: [DependencyService],
  exports: [DependencyService],
})
export class DependencyModule {}
