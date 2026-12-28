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
