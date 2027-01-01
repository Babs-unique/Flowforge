import { sanitizeFailureText } from '../../common/utils/sanitization.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { UnknownTaskHandlerError } from '../handlers/task-handler.errors.js';

export {
  sanitizeFailureText,
  toSafeErrorMessage,
  toSafeErrorName,
} from '../../common/utils/sanitization.js';

export type TaskFailureCategory =
  | 'handler'
  | 'configuration'
  | 'timeout'
  | 'serialization';

export class TaskCancellationRequestedError extends Error {
  constructor(
    message = 'Workflow execution cancellation was requested',
  ) {
    super(message);
    this.name = TaskCancellationRequestedError.name;
  }
}

export class TaskResultSerializationError extends Error {
  constructor(message = 'Task handler result is not JSON-serializable') {
    super(message);
    this.name = TaskResultSerializationError.name;
  }
}

export class TaskExecutionPersistenceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = TaskExecutionPersistenceError.name;
  }
}

export class TaskLifecycleWriteConflictError extends Error {
  constructor() {
    super('Current task attempt is no longer running');
    this.name = TaskLifecycleWriteConflictError.name;
  }
}

export class TaskHeartbeatError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = TaskHeartbeatError.name;
  }
}

export interface TaskHandlerErrorOptions extends ErrorOptions {
  code?: string;
  category?: TaskFailureCategory;
}

/**
 * Base error handlers can throw to make the retry decision explicit.
 * Handlers that throw unknown errors are treated as retryable handler
 * failures; permanent errors should use NonRetryableTaskError or
 * TaskConfigurationError.
 */
export class TaskHandlerError extends Error {
  readonly retryable: boolean;
  readonly code: string;
  readonly category: TaskFailureCategory;

  constructor(
    message: string,
    options: TaskHandlerErrorOptions & { retryable?: boolean } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = this.constructor.name;
    this.retryable = options.retryable ?? true;
    this.code = sanitizeFailureText(
      options.code ?? 'TASK_HANDLER_ERROR',
      'TASK_HANDLER_ERROR',
      100,
    );
    this.category = options.category ?? 'handler';
  }
}

export class RetryableTaskError extends TaskHandlerError {
  constructor(message: string, options: TaskHandlerErrorOptions = {}) {
    super(message, {
      ...options,
      retryable: true,
      category: options.category ?? 'handler',
    });
  }
}

export class NonRetryableTaskError extends TaskHandlerError {
  constructor(message: string, options: TaskHandlerErrorOptions = {}) {
    super(message, {
      ...options,
      retryable: false,
      category: options.category ?? 'handler',
    });
  }
}

export class TaskConfigurationError extends NonRetryableTaskError {
  constructor(message: string, options: TaskHandlerErrorOptions = {}) {
    super(message, {
      ...options,
      code: options.code ?? 'INVALID_TASK_CONFIGURATION',
      category: 'configuration',
    });
  }
}

export interface TaskFailureDetails {
  name: string;
  message: string;
  category: TaskFailureCategory;
  retryable: boolean;
  code?: string;
}

export interface PersistedTaskFailure extends TaskFailureDetails {
  attempt?: number;
  maxAttempts?: number;
  retryExhausted?: boolean;
}

export function classifyTaskError(error: unknown): TaskFailureDetails {
  if (error instanceof TaskHandlerError) {
    return withOptionalCode(
      {
        name: sanitizeFailureText(error.name, 'TaskHandlerError', 128),
        message: sanitizeFailureText(error.message, 'Task handler failed', 1000),
        category: error.category,
        retryable: error.retryable,
      },
      error.code,
    );
  }

  if (error instanceof TaskResultSerializationError) {
    return {
      name: sanitizeFailureText(error.name, 'TaskResultSerializationError', 128),
      message: sanitizeFailureText(
        error.message,
        'Task result could not be serialized',
        1000,
      ),
      category: 'serialization',
      retryable: false,
      code: 'RESULT_SERIALIZATION_ERROR',
    };
  }

  if (error instanceof UnknownTaskHandlerError) {
    return {
      name: sanitizeFailureText(error.name, 'UnknownTaskHandlerError', 128),
      message: sanitizeFailureText(error.message, 'Unknown task handler', 1000),
      category: 'configuration',
      retryable: false,
      code: 'UNKNOWN_TASK_HANDLER',
    };
  }

  if (error instanceof Error) {
    return {
      name: sanitizeFailureText(error.name, 'TaskHandlerError', 128),
      message: sanitizeFailureText(error.message, 'Task handler failed', 1000),
      category: 'handler',
      retryable: true,
    };
  }

  return {
    name: 'TaskHandlerError',
    message:
      typeof error === 'string'
        ? sanitizeFailureText(error, 'Task handler failed', 1000)
        : 'Task handler threw a non-Error value',
    category: 'handler',
    retryable: true,
  };
}

export function leaseExpiredFailure(
  workerId: string | null,
  details: { retryExhausted?: boolean; attempt?: number; maxAttempts?: number } = {},
): PersistedTaskFailure {
  const failure: PersistedTaskFailure = {
    name: 'TaskLeaseExpiredError',
    message: sanitizeFailureText(
      `Task lease expired for worker ${workerId ?? 'unknown'}`,
      'Task lease expired',
      1000,
    ),
    category: 'timeout',
    retryable: true,
    code: 'TASK_LEASE_EXPIRED',
  };
  if (details.retryExhausted) {
    failure.retryExhausted = true;
  }
  if (details.attempt !== undefined) {
    failure.attempt = details.attempt;
  }
  if (details.maxAttempts !== undefined) {
    failure.maxAttempts = details.maxAttempts;
  }
  return failure;
}

export function toPersistedTaskFailure(
  details: TaskFailureDetails,
  extra: Pick<PersistedTaskFailure, 'attempt' | 'maxAttempts' | 'retryExhausted'> = {},
): PersistedTaskFailure {
  return {
    ...details,
    ...extra,
  };
}

export function toPrismaJsonObject(
  failure: PersistedTaskFailure,
): Prisma.InputJsonObject {
  return failure as unknown as Prisma.InputJsonObject;
}

function withOptionalCode(
  details: TaskFailureDetails,
  code: string | undefined,
): TaskFailureDetails {
  if (!code) return details;
  return {
    ...details,
    code: sanitizeFailureText(code, 'TASK_HANDLER_ERROR', 100),
  };
}
