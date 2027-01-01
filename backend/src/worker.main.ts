import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker/worker.module.js';
import { enableWorkerShutdownHooks } from './worker/runtime/worker-shutdown.service.js';
import { toSafeErrorMessage, toSafeErrorName } from './common/utils/sanitization.js';
import { HealthService } from './observability/health/health.service.js';
import { ObservabilityService } from './observability/core/observability.service.js';
import { startStandaloneHealthServer } from './observability/health/standalone-health-server.js';

const app = await NestFactory.createApplicationContext(WorkerModule, {
  bufferLogs: true,
});
app.get(ObservabilityService).installLogger(app);
enableWorkerShutdownHooks(app);
const logger = new Logger('WorkerBootstrap');
const config = app.get(ConfigService);

if (config.get<boolean>('HEALTH_HTTP_ENABLED', true)) {
  try {
    const healthServer = await startStandaloneHealthServer({
      port: config.getOrThrow<number>('WORKER_HEALTH_PORT'),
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
logger.log('Task execution worker is running');
