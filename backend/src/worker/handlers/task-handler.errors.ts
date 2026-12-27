export class DuplicateTaskHandlerError extends Error {
  constructor(handlerKey: string) {
    super(`A task handler is already registered for key "${handlerKey}"`);
    this.name = DuplicateTaskHandlerError.name;
  }
}

export class UnknownTaskHandlerError extends Error {
  constructor(handlerKey: string) {
    super(`No task handler is registered for key "${handlerKey}"`);
    this.name = UnknownTaskHandlerError.name;
  }
}
