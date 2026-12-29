export interface RetryPolicySnapshot {
  maxAttempts: number;
  retryInitialDelaySeconds: number;
  retryMaxDelaySeconds: number;
  retryBackoffMultiplier: number;
  retryJitterRatio: number;
}

export const MAX_RETRY_DELAY_SECONDS = 604_800;
export const DEFAULT_RETRY_JITTER_RATIO = 0.2;

/**
 * Calculates the delay before the next attempt after `failedAttemptNumber`
 * failed. The first retry uses the initial delay, and each following retry
 * multiplies by the backoff multiplier until the maximum delay is reached.
 * Jitter reduces the capped delay by up to `retryJitterRatio` so retries do
 * not all become eligible at the same instant and never exceed the cap.
 */
export function calculateRetryDelayMs(
  policy: RetryPolicySnapshot,
  failedAttemptNumber: number,
  random: () => number = Math.random,
): number {
  const maxSeconds = clampNumber(
    policy.retryMaxDelaySeconds,
    0,
    MAX_RETRY_DELAY_SECONDS,
  );
  const initialSeconds = clampNumber(
    policy.retryInitialDelaySeconds,
    0,
    maxSeconds,
  );
  const multiplier = clampNumber(policy.retryBackoffMultiplier, 1, 10);
  const exponent = Math.max(0, Math.floor(failedAttemptNumber) - 1);

  let baseSeconds = initialSeconds;
  if (baseSeconds > 0 && exponent > 0 && baseSeconds < maxSeconds) {
    if (multiplier === 1) {
      baseSeconds = Math.min(baseSeconds, maxSeconds);
    } else {
      // Avoid overflow from large attempt numbers/multipliers by bounding the
      // exponent to the point where the cap is reached.
      const capExponent = Math.ceil(
        Math.log(maxSeconds / baseSeconds) / Math.log(multiplier),
      );
      baseSeconds = Math.min(
        maxSeconds,
        baseSeconds * Math.pow(multiplier, Math.min(exponent, capExponent)),
      );
    }
  }
  baseSeconds = Math.min(baseSeconds, maxSeconds);

  const jitterRatio = clampNumber(policy.retryJitterRatio, 0, 1);
  const jitterSample = clampNumber(random(), 0, 1);
  const jitteredSeconds = Math.max(
    0,
    baseSeconds * (1 - jitterRatio * jitterSample),
  );
  return Math.round(jitteredSeconds * 1000);
}

export function hasRetryAttemptRemaining(
  policy: Pick<RetryPolicySnapshot, 'maxAttempts'>,
  failedAttemptNumber: number,
): boolean {
  return (
    Number.isInteger(failedAttemptNumber) &&
    failedAttemptNumber >= 1 &&
    failedAttemptNumber < Math.max(1, Math.floor(policy.maxAttempts))
  );
}

export function retryPolicyFromTask(task: RetryPolicySnapshot): RetryPolicySnapshot {
  return {
    maxAttempts: task.maxAttempts,
    retryInitialDelaySeconds: task.retryInitialDelaySeconds,
    retryMaxDelaySeconds: task.retryMaxDelaySeconds,
    retryBackoffMultiplier: task.retryBackoffMultiplier,
    retryJitterRatio: task.retryJitterRatio,
  };
}

function clampNumber(value: number, minimum: number, maximum: number): number {
  if (!Number.isFinite(value)) return minimum;
  return Math.min(maximum, Math.max(minimum, value));
}
