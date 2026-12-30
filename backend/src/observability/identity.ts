export type ObservabilityServiceName = 'api' | 'scheduler' | 'worker';

export interface ObservabilityIdentity {
  service: ObservabilityServiceName;
  environment: string;
}

function inferServiceFromArgv(): ObservabilityServiceName {
  const entry = process.argv[1] ?? '';
  if (entry.includes('scheduler.main')) return 'scheduler';
  if (entry.includes('worker.main')) return 'worker';
  return 'api';
}

let identity: ObservabilityIdentity = {
  service: inferServiceFromArgv(),
  environment: process.env.NODE_ENV ?? 'development',
};

export function configureObservabilityIdentity(
  service: ObservabilityServiceName,
  environment?: string,
): ObservabilityIdentity {
  identity = {
    service,
    environment: environment ?? process.env.NODE_ENV ?? 'development',
  };
  return identity;
}

export function getObservabilityIdentity(): ObservabilityIdentity {
  return identity;
}
