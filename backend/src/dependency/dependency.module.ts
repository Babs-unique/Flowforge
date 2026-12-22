import { Module } from '@nestjs/common';
import { DependencyService } from './dependency.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';

@Module({
  imports: [PrismaModule],
  providers: [DependencyService],
  exports: [DependencyService],
})
export class DependencyModule {}
