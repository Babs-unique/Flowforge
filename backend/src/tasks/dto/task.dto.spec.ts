import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateTaskDto } from './create-task.dto.js';
import { CreateTaskDependencyDto } from './create-task-dependency.dto.js';
import { UpdateTaskDto } from './update-task.dto.js';
import { UpdateTaskDependencyDto } from './update-task-dependency.dto.js';

describe('Task definition DTOs', () => {
  const validTask = {
    taskKey: 'send-email',
    name: 'Send email',
    handlerKey: 'email.send',
    configuration: { template: 'welcome' },
  };

  it('accepts a valid task definition', async () => {
    const dto = plainToInstance(CreateTaskDto, validTask);
    await expect(validate(dto)).resolves.toHaveLength(0);
  });

  it.each([
    ['array configuration', { configuration: [] }],
    ['invalid task key', { taskKey: 'Bad Key' }],
    ['invalid handler key', { handlerKey: 'Email Send' }],
    ['zero max attempts', { maxAttempts: 0 }],
    ['timeout beyond maximum', { timeoutSeconds: 604_801 }],
    ['negative retry delay', { retryInitialDelaySeconds: -1 }],
    ['backoff above maximum', { retryBackoffMultiplier: 11 }],
  ])('rejects %s', async (_label, override) => {
    const dto = plainToInstance(CreateTaskDto, {
      ...validTask,
      ...override,
    });
    const errors = await validate(dto);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('rejects null values for non-nullable update fields', async () => {
    const dto = plainToInstance(UpdateTaskDto, {
      handlerKey: null,
      configuration: null,
      maxAttempts: null,
    });
    const errors = await validate(dto);
    expect(errors.map((error) => error.property)).toEqual(
      expect.arrayContaining(['handlerKey', 'configuration', 'maxAttempts']),
    );
  });

  it('validates dependency task IDs and conditions', async () => {
    const valid = plainToInstance(CreateTaskDependencyDto, {
      predecessorTaskId: '4a79c6be-20a6-44d8-9d8e-1fb6fae17d95',
      dependentTaskId: '20cc4f08-e68a-4a46-9e1d-39df7cd22d8b',
    });
    await expect(validate(valid)).resolves.toHaveLength(0);

    for (const condition of ['SUCCESS', 'FAILURE', 'ALWAYS']) {
      const conditional = plainToInstance(CreateTaskDependencyDto, {
        predecessorTaskId: '4a79c6be-20a6-44d8-9d8e-1fb6fae17d95',
        dependentTaskId: '20cc4f08-e68a-4a46-9e1d-39df7cd22d8b',
        condition,
      });
      await expect(validate(conditional)).resolves.toHaveLength(0);
    }

    const invalid = plainToInstance(CreateTaskDependencyDto, {
      predecessorTaskId: 'not-a-uuid',
      dependentTaskId: '20cc4f08-e68a-4a46-9e1d-39df7cd22d8b',
      condition: 'NEVER',
    });
    const errors = await validate(invalid);
    expect(errors.map((error) => error.property)).toEqual(
      expect.arrayContaining(['predecessorTaskId', 'condition']),
    );

    const invalidUpdate = plainToInstance(UpdateTaskDependencyDto, {
      dependentTaskId: null,
      condition: 'NEVER',
    });
    const updateErrors = await validate(invalidUpdate);
    expect(updateErrors.map((error) => error.property)).toEqual(
      expect.arrayContaining(['dependentTaskId', 'condition']),
    );
  });
});
