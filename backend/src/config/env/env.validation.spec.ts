import {
  environmentSchema,
  schedulerEnvironmentSchema,
  validateEnvironment,
  validateSchedulerEnvironment,
  validateWorkerEnvironment,
  workerEnvironmentSchema,
} from './env.validation.js';

describe('environment configuration', () => {
  const validEnvironment = {
    DATABASE_URL: 'postgresql://user:password@localhost:5432/flowforge',
    JWT_ACCESS_SECRET: 'a'.repeat(32),
    JWT_REFRESH_SECRET: 'b'.repeat(32),
  };

  it('applies defaults and parses numeric ports', () => {
    expect(
      validateEnvironment({
        ...validEnvironment,
        PORT: '4000',
      }),
    ).toMatchObject({
      NODE_ENV: 'development',
      PORT: 4000,
      SCHEDULER_POLL_INTERVAL_MS: 5000,
      SCHEDULER_BATCH_SIZE: 100,
      JWT_ACCESS_TOKEN_EXPIRATION: 900,
      JWT_REFRESH_TOKEN_EXPIRATION: 2_592_000,
      SWAGGER_ENABLED: true,
    });
  });

  it('parses the Swagger feature flag', () => {
    expect(
      validateEnvironment({ ...validEnvironment, SWAGGER_ENABLED: 'false' })
        .SWAGGER_ENABLED,
    ).toBe(false);
    expect(
      validateEnvironment({ ...validEnvironment, SWAGGER_ENABLED: 'on' })
        .SWAGGER_ENABLED,
    ).toBe(true);
    expect(
      environmentSchema.safeParse({
        ...validEnvironment,
        SWAGGER_ENABLED: 'maybe',
      }).success,
    ).toBe(false);
  });

  it('rejects a missing database URL', () => {
    expect(environmentSchema.safeParse({}).success).toBe(false);
  });

  it('rejects invalid URLs and ports', () => {
    expect(
      environmentSchema.safeParse({
        ...validEnvironment,
        DATABASE_URL: 'https://localhost/database',
        PORT: 'not-a-port',
      }).success,
    ).toBe(false);
  });

  it('requires Observe credentials as a pair', () => {
    expect(
      environmentSchema.safeParse({
        ...validEnvironment,
        OBSERVE_APP_KEY: 'configured-key',
      }).success,
    ).toBe(false);
  });

  it('requires separate strong JWT secrets and trusted production origins', () => {
    expect(
      environmentSchema.safeParse({
        ...validEnvironment,
        JWT_REFRESH_SECRET: validEnvironment.JWT_ACCESS_SECRET,
        NODE_ENV: 'production',
        CORS_ORIGINS: 'https://app.example.com',
      }).success,
    ).toBe(false);
    expect(
      environmentSchema.safeParse({
        ...validEnvironment,
        NODE_ENV: 'production',
        CORS_ORIGINS: 'https://app.example.com',
      }).success,
    ).toBe(true);
  });

  it('parses token expiration shorthand into seconds and rejects invalid durations', () => {
    expect(
      validateEnvironment({
        ...validEnvironment,
        JWT_ACCESS_TOKEN_EXPIRATION: '15m',
        JWT_REFRESH_TOKEN_EXPIRATION: '7d',
      }),
    ).toMatchObject({
      JWT_ACCESS_TOKEN_EXPIRATION: 900,
      JWT_REFRESH_TOKEN_EXPIRATION: 604_800,
    });

    expect(
      environmentSchema.safeParse({
        ...validEnvironment,
        JWT_ACCESS_TOKEN_EXPIRATION: '15 minutes',
        JWT_REFRESH_TOKEN_EXPIRATION: '7d',
      }).success,
    ).toBe(false);
  });

  it('validates database and Redis settings for the independent worker process', () => {
    expect(
      validateWorkerEnvironment({
        DATABASE_URL: 'postgresql://user:password@localhost:5432/flowforge',
        REDIS_HOST: 'redis.internal',
        REDIS_PORT: '6380',
        REDIS_PASSWORD: 'secret',
      }),
    ).toEqual({
      DATABASE_URL: 'postgresql://user:password@localhost:5432/flowforge',
      REDIS_HOST: 'redis.internal',
      REDIS_PORT: 6380,
      REDIS_PASSWORD: 'secret',
      WORKER_SHUTDOWN_GRACE_PERIOD_MS: 30_000,
      WORKER_LEASE_DURATION_MS: 30_000,
      WORKER_HEARTBEAT_INTERVAL_MS: 10_000,
      WORKER_HEALTH_PORT: 3032,
      HEALTH_HTTP_ENABLED: true,
      TRACING_ENABLED: true,
      METRICS_ENABLED: true,
      HEALTH_CACHE_TTL_MS: 5_000,
      HEALTH_CHECK_TIMEOUT_MS: 2_000,
    });
    expect(
      workerEnvironmentSchema.safeParse({
        DATABASE_URL: 'postgresql://user:password@localhost:5432/flowforge',
        REDIS_PORT: 'invalid',
      }).success,
    ).toBe(false);
    expect(
      validateWorkerEnvironment({
        DATABASE_URL: 'postgresql://user:password@localhost:5432/flowforge',
        WORKER_ID: 'worker-process-1',
        WORKER_SHUTDOWN_GRACE_PERIOD_MS: '5000',
      }),
    ).toMatchObject({
      WORKER_ID: 'worker-process-1',
      WORKER_SHUTDOWN_GRACE_PERIOD_MS: 5_000,
    });
    expect(
      workerEnvironmentSchema.safeParse({
        DATABASE_URL: 'postgresql://user:password@localhost:5432/flowforge',
        WORKER_SHUTDOWN_GRACE_PERIOD_MS: '500',
      }).success,
    ).toBe(false);
    expect(
      workerEnvironmentSchema.safeParse({
        DATABASE_URL: 'https://localhost/database',
      }).success,
    ).toBe(false);
    expect(
      validateWorkerEnvironment({
        DATABASE_URL: 'postgresql://user:password@localhost:5432/flowforge',
        WORKER_LEASE_DURATION_MS: '15000',
        WORKER_HEARTBEAT_INTERVAL_MS: '5000',
      }),
    ).toMatchObject({
      WORKER_LEASE_DURATION_MS: 15_000,
      WORKER_HEARTBEAT_INTERVAL_MS: 5_000,
    });
    expect(
      workerEnvironmentSchema.safeParse({
        DATABASE_URL: 'postgresql://user:password@localhost:5432/flowforge',
        WORKER_LEASE_DURATION_MS: '5000',
        WORKER_HEARTBEAT_INTERVAL_MS: '5000',
      }).success,
    ).toBe(false);
  });

  it('validates database and Redis settings for the independent scheduler process', () => {
    expect(
      validateSchedulerEnvironment({
        DATABASE_URL: 'postgresql://user:password@localhost:5432/flowforge',
        REDIS_HOST: 'redis.internal',
        REDIS_PORT: '6380',
        REDIS_PASSWORD: 'secret',
      }),
    ).toEqual({
      DATABASE_URL: 'postgresql://user:password@localhost:5432/flowforge',
      REDIS_HOST: 'redis.internal',
      REDIS_PORT: 6380,
      REDIS_PASSWORD: 'secret',
      SCHEDULER_POLL_INTERVAL_MS: 5_000,
      SCHEDULER_BATCH_SIZE: 100,
      SCHEDULER_SHUTDOWN_GRACE_PERIOD_MS: 30_000,
      OUTBOX_PUBLISH_TIMEOUT_MS: 5_000,
      SCHEDULER_HEALTH_PORT: 3031,
      HEALTH_HTTP_ENABLED: true,
      TRACING_ENABLED: true,
      METRICS_ENABLED: true,
      HEALTH_CACHE_TTL_MS: 5_000,
      HEALTH_CHECK_TIMEOUT_MS: 2_000,
    });
    expect(
      schedulerEnvironmentSchema.safeParse({
        DATABASE_URL: 'postgresql://user:password@localhost:5432/flowforge',
        SCHEDULER_POLL_INTERVAL_MS: '500',
      }).success,
    ).toBe(false);
    expect(
      schedulerEnvironmentSchema.safeParse({
        DATABASE_URL: 'postgresql://user:password@localhost:5432/flowforge',
        SCHEDULER_SHUTDOWN_GRACE_PERIOD_MS: '500',
      }).success,
    ).toBe(false);
    expect(
      schedulerEnvironmentSchema.safeParse({
        DATABASE_URL: 'https://localhost/database',
      }).success,
    ).toBe(false);
    expect(
      schedulerEnvironmentSchema.safeParse({
        DATABASE_URL: 'postgresql://user:password@localhost:5432/flowforge',
        REDIS_PORT: 'invalid',
      }).success,
    ).toBe(false);
  });
});
