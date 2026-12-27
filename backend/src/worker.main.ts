import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker/worker.module.js';
import { enableWorkerShutdownHooks } from './worker/worker-shutdown.service.js';

const app = await NestFactory.createApplicationContext(WorkerModule);
enableWorkerShutdownHookstdownHooks(app);
const logger = new Logger('WorkerBootstrap');
logger.log('Task execution worker is running');
