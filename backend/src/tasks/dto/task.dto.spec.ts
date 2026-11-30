import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateTaskDto } from './create-task.dto.js';
import { UpdateTaskDto } from './update-task.dto.js';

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
});
