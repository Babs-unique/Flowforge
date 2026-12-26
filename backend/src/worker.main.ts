import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker/worker.module.js';

const app = await NestFactory.createApplicationContext(WorkerModule);
new Logger('WorkerBootstrap').log('Task execution worker is running');

process.on('SIGTERM', () => void app.close());
process.on('SIGINT', () => void app.close());
