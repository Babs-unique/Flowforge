import { ExampleFailureHandler } from './example-failure.handler.js';
import { ExampleTaskHandler } from './example-task.handler.js';
import {
  DuplicateTaskHandlerError,
  UnknownTaskHandlerError,
} from './task-handler.errors.js';
import { TaskHandlerRegistry } from './task-handler-registry.service.js';
import type { TaskHandler } from './task-handler.interface.js';

describe('TaskHandlerRegistry', () => {
  it('registers and resolves a handler by its handler key', () => {
    const registry = new TaskHandlerRegistry();
    const handler: TaskHandler = {
      handlerKey: 'test.echo',
      handle: (configuration) => configuration,
    };

    registry.register(handler);

    expect(registry.resolve('test.echo')).toBe(handler);
  });

  it('rejects duplicate handler keys', () => {
    const registry = new TaskHandlerRegistry();
    const first: TaskHandler = {
      handlerKey: 'test.echo',
      handle: () => undefined,
    };
    const second: TaskHandler = {
      handlerKey: 'test.echo',
      handle: () => undefined,
    };
    registry.register(first);

    expect(() => registry.register(second)).toThrow(DuplicateTaskHandlerError);
    expect(() => registry.register(second)).toThrow('test.echo');
  });

  it('throws a domain-specific error for an unknown handler key', () => {
    const registry = new TaskHandlerRegistry();

    expect(() => registry.resolve('missing.handler')).toThrow(
      UnknownTaskHandlerError,
    );
    expect(() => registry.resolve('missing.handler')).toThrow(
      'No task handler is registered for key "missing.handler"',
    );
  });

  it('reports whether a handler key is registered', () => {
    const registry = new TaskHandlerRegistry();
    registry.register(new ExampleTaskHandler());
    registry.register(new ExampleFailureHandler());

    expect(registry.has('example.echo')).toBe(true);
    expect(registry.has('example.fail')).toBe(true);
    expect(registry.has('missing.handler')).toBe(false);
  });

  it('provides a simple example handler that echoes its configuration', () => {
    const registry = new TaskHandlerRegistry();
    const example = new ExampleTaskHandler();
    registry.register(example);

    expect(registry.resolve('example.echo')).toBe(example);
    expect(example.handle({ message: 'example' })).toEqual({
      message: 'example',
    });
  });

  it('provides a registered handler that fails deterministically', () => {
    const registry = new TaskHandlerRegistry();
    const failure = new ExampleFailureHandler();
    registry.register(failure);

    expect(registry.resolve('example.fail')).toBe(failure);
    expect(() => failure.handle()).toThrow(
      'Example task handler failed as configured',
    );
  });
});
