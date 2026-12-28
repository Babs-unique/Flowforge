import { Injectable } from '@nestjs/common';
import type { TaskHandler } from './task-handler.interface.js';
import {
  DuplicateTaskHandlerError,
  UnknownTaskHandlerError,
} from './task-handler.errors.js';

@Injectable()
export class TaskHandlerRegistry {
  private readonly handlers = new Map<string, TaskHandler>();

  register(handler: TaskHandler): void {
    // Fail at startup instead of silently replacing a handler implementation.
    if (this.handlers.has(handler.handlerKey)) {
      throw new DuplicateTaskHandlerError(handler.handlerKey);
    }

    this.handlers.set(handler.handlerKey, handler);
  }

  has(handlerKey: string): boolean {
    return this.handlers.has(handlerKey);
  }

  resolve(handlerKey: string): TaskHandler {
    const handler = this.handlers.get(handlerKey);
    if (!handler) {
      throw new UnknownTaskHandlerError(handlerKey);
    }

    return handler;
  }
}
