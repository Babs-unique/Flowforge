import {
  sanitizeFailureText,
  toSafeErrorMessage,
  toSafeErrorName,
} from './sanitization.js';
import { UnknownTaskHandlerError } from '../../worker/handlers/task-handler.errors.js';
import {
  NonRetryableTaskError,
  TaskConfigurationError,
  TaskHandlerError,
  TaskResultSerializationError,
  classifyTaskError,
  leaseExpiredFailure,
  toPersistedTaskFailure,
} from '../../worker/execution/task-execution.errors.js';

describe('sanitization', () => {
  it('bounds text, replaces control characters, and redacts credentials', () => {
    const sanitized = sanitizeFailureText(
      `connect postgres://user:supersecret@db.local:5432/app password=hunter2\n${'x'.repeat(200)}`,
      'fallback',
      80,
    );

    expect(sanitized).toContain('postgres://***:***@db.local:5432/app');
    expect(sanitized).toContain('password=***');
    expect(sanitized).not.toContain('supersecret');
    expect(sanitized).not.toContain('hunter2');
    expect(sanitized).not.toContain('\n');
    expect(sanitized.length).toBeLessThanOrEqual(80);
  });

  it('uses the fallback when input is empty or only control characters', () => {
    expect(sanitizeFailureText('  \u0000\n ', 'fallback')).toBe('fallback');
  });

  it('extracts safe error details from arbitrary values', () => {
    const error = new Error('secret token=abc123');
    expect(toSafeErrorMessage(error, 'fallback')).toBe('secret token=***');
    expect(toSafeErrorName(error, 'fallback')).toBe('Error');
    expect(toSafeErrorName({ name: 'Nope' }, 'fallback')).toBe('fallback');
    expect(toSafeErrorMessage(42, 'fallback')).toBe('fallback');
  });
});

describe('task failure classification', () => {
  it('classifies retryable, non-retryable, configuration, and serialization errors', () => {
    expect(classifyTaskError(new TaskHandlerError('temporary'))).toEqual({
      name: 'TaskHandlerError',
      message: 'temporary',
      category: 'handler',
      retryable: true,
      code: 'TASK_HANDLER_ERROR',
    });
    expect(
      classifyTaskError(
        new NonRetryableTaskError('permanent', { code: 'PERMANENT' }),
      ),
    ).toMatchObject({
      name: 'NonRetryableTaskError',
      retryable: false,
      code: 'PERMANENT',
    });
    expect(
      classifyTaskError(new TaskConfigurationError('bad configuration')),
    ).toMatchObject({
      category: 'configuration',
      retryable: false,
      code: 'INVALID_TASK_CONFIGURATION',
    });
    expect(
      classifyTaskError(new UnknownTaskHandlerError('missing.handler')),
    ).toMatchObject({
      category: 'configuration',
      retryable: false,
      code: 'UNKNOWN_TASK_HANDLER',
    });
    expect(classifyTaskError(new TaskResultSerializationError())).toMatchObject({
      category: 'serialization',
      retryable: false,
      code: 'RESULT_SERIALIZATION_ERROR',
    });
  });

  it('treats unknown errors and non-error values as retryable handler failures with bounded metadata', () => {
    expect(classifyTaskError(new Error('boom'))).toEqual({
      name: 'Error',
      message: 'boom',
      category: 'handler',
      retryable: true,
    });
    expect(classifyTaskError('plain failure')).toEqual({
      name: 'TaskHandlerError',
      message: 'plain failure',
      category: 'handler',
      retryable: true,
    });
    expect(classifyTaskError({ secret: 'value' })).toEqual({
      name: 'TaskHandlerError',
      message: 'Task handler threw a non-Error value',
      category: 'handler',
      retryable: true,
    });
  });

  it('builds structured timeout and persisted failure metadata', () => {
    const timeout = leaseExpiredFailure('worker-a', {
      attempt: 2,
      maxAttempts: 2,
      retryExhausted: true,
    });
    expect(timeout).toEqual({
      name: 'TaskLeaseExpiredError',
      message: 'Task lease expired for worker worker-a',
      category: 'timeout',
      retryable: true,
      code: 'TASK_LEASE_EXPIRED',
      attempt: 2,
      maxAttempts: 2,
      retryExhausted: true,
    });
    expect(
      toPersistedTaskFailure(
        classifyTaskError(new Error('boom')),
        { attempt: 1, maxAttempts: 3 },
      ),
    ).toEqual({
      name: 'Error',
      message: 'boom',
      category: 'handler',
      retryable: true,
      attempt: 1,
      maxAttempts: 3,
    });
  });
});
