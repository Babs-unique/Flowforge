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
}

export interface TaskHandler<TConfiguration = unknown, TResult = unknown> {
  readonly handlerKey: string;
  handle(
    configuration: TConfiguration,
    context?: TaskHandlerContext,
  ): TResult | Promise<TResult>;
}
