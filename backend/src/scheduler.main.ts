import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { SchedulerModule } from './scheduler/scheduler.module.js';
import { enableSchedulerShutdownHooks } from './scheduler/shutdown/scheduler-shutdown.service.js';
import { toSafeErrorMessage, toSafeErrorName } from './common/utils/sanitization.js';
import { HealthService } from './observability/health/health.service.js';
import { ObservabilityService } from './observability/core/observability.service.js';
import { startStandaloneHealthServer } from './observability/health/standalone-health-server.js';

const app = await NestFactory.createApplicationContext(SchedulerModule, {
  bufferLogs: true,
});
app.get(ObservabilityService).installLogger(app);
enableSchedulerShutdownHooks(app);
const logger = new Logger('SchedulerBootstrap');
const config = app.get(ConfigService);

if (config.get<boolean>('HEALTH_HTTP_ENABLED', true)) {
  try {
    const healthServer = await startStandaloneHealthServer({
      port: config.getOrThrow<number>('SCHEDULER_HEALTH_PORT'),
      health: app.get(HealthService),
      metricsEnabled: config.get<boolean>('METRICS_ENABLED', true),
      metricsToken: config.get<string>('METRICS_TOKEN'),
    });
    const closeHealthServer = () => {
      void healthServer.close();
    };
    process.once('SIGTERM', closeHealthServer);
    process.once('SIGINT', closeHealthServer);
    logger.log(
      JSON.stringify({
        event: 'health.server.started',
        host: healthServer.host,
        port: healthServer.port,
      }),
    );
  } catch (error) {
    logger.error(
      JSON.stringify({
        event: 'health.server.failed',
        errorName: toSafeErrorName(error),
        error: toSafeErrorMessage(error, 'Could not start health server'),
      }),
    );
  }
}
logger.log('Scheduler process is running');
