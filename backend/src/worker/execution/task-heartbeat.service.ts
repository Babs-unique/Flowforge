import { Injectable, OnApplicationShutdown, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TaskHeartbeatError } from './task-execution.errors.js';
import type { TaskAttemptReference } from './task-execution.service.js';
import { TaskExecutionService } from './task-execution.service.js';

export const TASK_HEARTBEAT_INTERVAL_MS = 10_000;

export class TaskHeartbeatSession {
  private active = true;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private heartbeatFailure: unknown;
  private heartbeatFailed = false;
  private cleanupCalled = false;

  constructor(
    private readonly update: () => Promise<boolean>,
    private readonly onStop: () => void,
    private readonly intervalMs = TASK_HEARTBEAT_INTERVAL_MS,
  ) {
    this.scheduleNext();
  }

  get failure(): unknown {
    return this.heartbeatFailure;
  }

  get failed(): boolean {
    return this.heartbeatFailed;
  }

  async stop(): Promise<void> {
    if (this.active) {
      this.active = false;
      if (this.timer) clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.inFlight;
    if (!this.cleanupCalled) {
      this.cleanupCalled = true;
      this.onStop();
    }
  }

  private scheduleNext(): void {
    // Schedule the next tick only after the current write settles, preventing
    // overlapping database updates when PostgreSQL is slow.
    if (!this.active) return;
    this.timer = setTimeout(() => {
      this.inFlight = this.sendHeartbeat();
      void this.inFlight;
    }, this.intervalMs);
  }

  private async sendHeartbeat(): Promise<void> {
    try {
      const updated = await this.update();
      if (!updated) {
        throw new TaskHeartbeatError(
          'Heartbeat rejected because the task attempt is no longer active',
        );
      }
    } catch (error) {
      this.heartbeatFailed = true;
      this.heartbeatFailure = error;
      this.active = false;
    } finally {
      this.inFlight = undefined;
      this.timer = undefined;
      this.scheduleNext();
    }
  }
}

@Injectable()
export class TaskHeartbeatService implements OnApplicationShutdown {
  private readonly sessions = new Set<TaskHeartbeatSession>();
  private readonly intervalMs: number;

  constructor(
    private readonly taskExecutions: TaskExecutionService,
    @Optional() config?: ConfigService,
  ) {
    this.intervalMs =
      config?.get<number>(
        'WORKER_HEARTBEAT_INTERVAL_MS',
        TASK_HEARTBEAT_INTERVAL_MS,
      ) ?? TASK_HEARTBEAT_INTERVAL_MS;
  }

  start(
    taskExecutionId: string,
    attempt: TaskAttemptReference,
    workerId: string,
  ): TaskHeartbeatSession {
    let session: TaskHeartbeatSession;
    // The session waits for each renewal to settle before scheduling the next
    // one, preventing overlapping heartbeat and lease-renewal writes.
    session = new TaskHeartbeatSession(
      () => this.taskExecutions.renewLease(taskExecutionId, attempt, workerId),
      () => this.sessions.delete(session),
      this.intervalMs,
    );
    this.sessions.add(session);
    return session;
  }

  async onApplicationShutdown(): Promise<void> {
    // BullMQ drains active jobs during module destruction. Cleanup here lets
    // those jobs keep heartbeating until their processor calls stop itself.
    await Promise.all([...this.sessions].map((session) => session.stop()));
  }
}
