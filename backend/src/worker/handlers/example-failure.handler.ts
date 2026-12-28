import { Injectable } from '@nestjs/common';
import type { TaskHandler } from './task-handler.interface.js';

export class ExampleTaskFailureError extends Error {
  constructor() {
    super('Example task handler failed as configured');
    this.name = ExampleTaskFailureError.name;
  }
}

@Injectable()
export class ExampleFailureHandler implements TaskHandler {
  readonly handlerKey = 'example.fail';

  handle(): never {
    throw new ExampleTaskFailureError();
  }
}
