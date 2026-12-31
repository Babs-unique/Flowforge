export interface TaskHandlerContext {
  taskExecutionId: string;
  workflowExecutionId: string;
  taskKey: string;
  attemptId: string;
  attemptNumber: number;
  /**
   * Stable across retries of the same logical task execution. Handlers should
   * use this value (or their own downstream idempotency key derived from it)
   * when calling external systems. It is not a guarantee of exactly-once
   * execution: PostgreSQL fencing protects database state, while external
   * side effects require downstream idempotency support.
   */
  idempotencyKey: string;
  /**
   * Cooperative cancellation checkpoints. Long-running handlers should call
   * these between side-effect-safe units of work. A handler that never checks
   * them (or ignores the signal) is non-interruptible and will finish before
   * cancellation can complete.
   */
  isCancellationRequested(): Promise<boolean>;
  throwIfCancellationRequested(): Promise<void>;
}

export interface TaskHandler<TConfiguration = unknown, TResult = unknown> {
  readonly handlerKey: string;
  handle(
    configuration: TConfiguration,
    context?: TaskHandlerContext,
  ): TResult | Promise<TResult>;
}
