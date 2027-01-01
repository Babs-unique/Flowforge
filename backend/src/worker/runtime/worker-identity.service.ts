import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { WorkerStatus } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/services/prisma.service.js';

@Injectable()
export class WorkerIdentityService implements OnApplicationShutdown {
  private readonly logger = new Logger(WorkerIdentityService.name);
  readonly workerId: string;
  private readonly hostName = hostname().slice(0, 48);

  constructor(private readonly prisma: PrismaService) {
    const configuredId = process.env.WORKER_ID?.trim();
    this.workerId =
      configuredId || `${this.hostName}-${process.pid}-${randomUUID()}`;
  }

  async onApplicationShutdown(): Promise<void> {
    try {
      await this.prisma.worker.updateMany({
        where: { workerId: this.workerId },
        data: { status: WorkerStatus.OFFLINE },
      });
    } catch (error) {
      this.logger.error('Could not mark worker offline during shutdown', error);
      throw error;
    }
  }
}
