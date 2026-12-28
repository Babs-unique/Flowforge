export interface TaskHandler<TConfiguration = unknown, TResult = unknown> {
  readonly handlerKey: string;
  handle(configuration: TConfiguration): TResult | Promise<TResult>;
}
