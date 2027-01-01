import { Module } from '@nestjs/common';
import { PrismaService } from './services/prisma.service.js';

// Prisma is a shared infrastructure provider; consuming modules do not create
// or disconnect their own database clients.
@Module({
  providers: [PrismaService],
  exports: [PrismaService],
})
export class PrismaModule {}
