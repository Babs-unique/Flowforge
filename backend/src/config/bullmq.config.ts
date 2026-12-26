import type { ConfigService } from '@nestjs/config';

export function createBullMqOptions(config: ConfigService) {
  return {
    connection: {
      host: config.get<string>('REDIS_HOST'),
      port: config.get<number>('REDIS_PORT'),
      password: config.get<string>('REDIS_PASSWORD'),
    },
  };
}
