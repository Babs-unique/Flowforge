import {
  calculateRetryDelayMs,
  hasRetryAttemptRemaining,
  type RetryPolicySnapshot,
} from './retry-policy.js';

function policy(overrides: Partial<RetryPolicySnapshot> = {}): RetryPolicySnapshot {
  return {
    maxAttempts: 4,
    retryInitialDelaySeconds: 5,
    retryMaxDelaySeconds: 300,
    retryBackoffMultiplier: 2,
    retryJitterRatio: 0,
    ...overrides,
  };
}

describe('retry policy', () => {
  it('uses the initial delay for the first retry and multiplies later delays', () => {
    expect(calculateRetryDelayMs(policy(), 1)).toBe(5_000);
    expect(calculateRetryDelayMs(policy(), 2)).toBe(10_000);
    expect(calculateRetryDelayMs(policy(), 3)).toBe(20_000);
    expect(calculateRetryDelayMs(policy(), 4)).toBe(40_000);
  });

  it('caps exponential backoff at retryMaxDelaySeconds', () => {
    const capped = policy({
      retryInitialDelaySeconds: 100,
      retryMaxDelaySeconds: 250,
      retryBackoffMultiplier: 2,
    });
    expect(calculateRetryDelayMs(capped, 1)).toBe(100_000);
    expect(calculateRetryDelayMs(capped, 2)).toBe(200_000);
    expect(calculateRetryDelayMs(capped, 3)).toBe(250_000);
    expect(calculateRetryDelayMs(capped, 50)).toBe(250_000);
    expect(calculateRetryDelayMs(capped, 10_000)).toBe(250_000);
  });

  it('applies downward jitter deterministically and never exceeds the cap', () => {
    const jittered = policy({ retryJitterRatio: 0.2 });

    expect(calculateRetryDelayMs(jittered, 1, () => 0)).toBe(5_000);
    expect(calculateRetryDelayMs(jittered, 1, () => 0.5)).toBe(4_500);
    expect(calculateRetryDelayMs(jittered, 1, () => 1)).toBe(4_000);

    const capped = policy({
      retryInitialDelaySeconds: 100,
      retryMaxDelaySeconds: 100,
      retryJitterRatio: 0.5,
    });
    expect(calculateRetryDelayMs(capped, 2, () => 0)).toBe(100_000);
    expect(calculateRetryDelayMs(capped, 2, () => 1)).toBe(50_000);
  });

  it('supports zero delays and clamps out-of-range snapshot values', () => {
    expect(
      calculateRetryDelayMs(
        policy({
          retryInitialDelaySeconds: 0,
          retryMaxDelaySeconds: 0,
          retryJitterRatio: 1,
        }),
        3,
        () => 0.5,
      ),
    ).toBe(0);
    expect(
      calculateRetryDelayMs(
        policy({
          retryInitialDelaySeconds: 999_999,
          retryMaxDelaySeconds: 999_999,
        }),
        2,
      ),
    ).toBe(604_800_000);
    expect(calculateRetryDelayMs(policy({ retryJitterRatio: 5 }), 1, () => 1)).toBe(
      0,
    );
  });

  it('only allows retries while attempts remain', () => {
    expect(hasRetryAttemptRemaining({ maxAttempts: 3 }, 1)).toBe(true);
    expect(hasRetryAttemptRemaining({ maxAttempts: 3 }, 2)).toBe(true);
    expect(hasRetryAttemptRemaining({ maxAttempts: 3 }, 3)).toBe(false);
    expect(hasRetryAttemptRemaining({ maxAttempts: 3 }, 4)).toBe(false);
    expect(hasRetryAttemptRemaining({ maxAttempts: 1 }, 1)).toBe(false);
    expect(hasRetryAttemptRemaining({ maxAttempts: 0 }, 1)).toBe(false);
    expect(hasRetryAttemptRemaining({ maxAttempts: 3 }, 0)).toBe(false);
  });
});
