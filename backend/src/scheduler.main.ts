import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SchedulerModule } from './scheduler/scheduler.module.js';
import { enableSchedulerShutdownHooks } from './scheduler/scheduler-shutdown.service.js';

const app = await NestFactory.createApplicationContext(SchedulerModule);
enableSchedulerShutdownHooks(app);
const logger = new Logger('SchedulerBootstrap');
logger.log('Scheduler process is running');
