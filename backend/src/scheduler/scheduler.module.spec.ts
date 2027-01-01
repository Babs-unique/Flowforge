import { ConfigModule } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { CronExpression, ScheduleModule } from '@nestjs/schedule';
import { AppModule } from '../app.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { DependencyModule } from '../dependency/dependency.module.js';
import { ExecutionsModule } from '../executions/executions.module.js';
import { GraphModule } from '../graph/graph.module.js';
import { OrganizationsModule } from '../organizations/organizations.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { TasksModule } from '../tasks/tasks.module.js';
import { WorkflowsModule } from '../workflows/workflows.module.js';
import { OutboxPublisherService } from './outbox/outbox-publisher.service.js';
import { SchedulerLoopService } from './engine/scheduler-loop.service.js';
import { SchedulerModule } from './scheduler.module.js';
import { SchedulerService } from './engine/scheduler.service.js';
import { SchedulerShutdownService } from './shutdown/scheduler-shutdown.service.js';

async function importedModules(value: unknown): Promise<unknown[]> {
  const imports = Reflect.getMetadata('imports', value);
  if (!Array.isArray(imports)) return [];
  return Promise.all(
    imports.map(async (entry: unknown) => {
      const resolved = await entry;
      if (typeof resolved === 'function') return resolved;
      if (resolved && typeof resolved === 'object' && 'module' in resolved) {
        return (resolved as { module: unknown }).module;
      }
      return resolved;
    }),
  );
}

describe('SchedulerModule', () => {
  it('owns its infrastructure and cron registration without importing API modules', async () => {
    const imports = await importedModules(SchedulerModule);

    expect(imports).toEqual(
      expect.arrayContaining([
        ConfigModule,
        ScheduleModule,
        BullModule,
        PrismaModule,
        DependencyModule,
      ]),
    );
    for (const apiModule of [
      AppModule,
      AuthModule,
      OrganizationsModule,
      WorkflowsModule,
      TasksModule,
      ExecutionsModule,
      GraphModule,
    ]) {
      expect(imports).not.toContain(apiModule);
    }
    expect(Reflect.getMetadata('controllers', SchedulerModule)).toBeUndefined();
    expect(Reflect.getMetadata('providers', SchedulerModule)).toEqual(
      expect.arrayContaining([
        SchedulerService,
        SchedulerLoopService,
        OutboxPublisherService,
        SchedulerShutdownService,
      ]),
    );
  });

  it('registers both scheduler loops as named cron jobs', () => {
    const poll = Object.getOwnPropertyDescriptor(
      SchedulerLoopService.prototype,
      'poll',
    )?.value as object;
    const publishPending = Object.getOwnPropertyDescriptor(
      OutboxPublisherService.prototype,
      'publishPending',
    )?.value as object;

    expect(Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', poll)).toMatchObject({
      name: 'flowforge-scheduler-loop',
      cronTime: CronExpression.EVERY_SECOND,
    });
    expect(
      Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', publishPending),
    ).toMatchObject({
      name: 'flowforge-outbox-publisher',
      cronTime: CronExpression.EVERY_SECOND,
    });
  });

  it('keeps the API process free of scheduler module and cron registration', async () => {
    const imports = await importedModules(AppModule);

    expect(imports).not.toContain(SchedulerModule);
    expect(imports).not.toContain(ScheduleModule);
  });
});
