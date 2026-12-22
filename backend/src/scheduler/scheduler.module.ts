import { Module } from '@nestjs/common';
import { SchedulerService } from './scheduler.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';

@Module({
  imports: [PrismaModule],
  providers: [SchedulerService],
})
export class SchedulerModule {}
