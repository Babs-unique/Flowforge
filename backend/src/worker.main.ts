import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker/worker.module.js';

const app = await NestFactory.createApplicationContext(WorkerModule);
const logger = new Logger('WorkerBootstrap');
logger.log('Task execution worker is running');

const SHUTDOWN_TIMEOUT_MS = 10_000;
let shutdownStarted = false;

function shutdown(signal: NodeJS.Signals): void {
  if (shutdownStarted) return;
  shutdownStarted = true;
  logger.log(`Received ${signal}; closing worker`);

  const timeout = setTimeout(() => {
    logger.error(`Worker shutdown exceeded ${SHUTDOWN_TIMEOUT_MS}ms`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);

  void app.close().then(
    () => {
      clearTimeout(timeout);
      logger.log('Worker shutdown completed');
    },
    (error: unknown) => {
      logger.error('Worker shutdown failed', error);
      process.exit(1);
    },
  );
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
