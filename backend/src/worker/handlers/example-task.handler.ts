import { Injectable } from '@nestjs/common';
import type { TaskHandler } from './task-handler.interface.js';

@Injectable()
export class ExampleTaskHandler implements TaskHandler {
  readonly handlerKey = 'example.echo';

  handle(configuration: unknown): unknown {
    return configuration;
  }
}
