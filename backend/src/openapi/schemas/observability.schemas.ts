import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class DependencyCheckDto {
  @ApiProperty({ enum: ['postgresql', 'redis'], example: 'postgresql' })
  dependency!: 'postgresql' | 'redis';

  @ApiProperty({ enum: ['healthy', 'unhealthy'], example: 'healthy' })
  status!: 'healthy' | 'unhealthy';

  @ApiProperty({ example: 2.41 })
  latencyMs!: number;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  checkedAt!: string;

  @ApiPropertyOptional({
    example: 'connect ECONNREFUSED 127.0.0.1:6379',
    description: 'Sanitized, bounded failure text when unhealthy.',
  })
  error?: string;
}

export class DependencyReportDto {
  @ApiProperty({ enum: ['ok', 'degraded'], example: 'ok' })
  status!: 'ok' | 'degraded';

  @ApiProperty({ enum: ['api', 'scheduler', 'worker'], example: 'api' })
  service!: 'api' | 'scheduler' | 'worker';

  @ApiProperty({ example: 'development' })
  environment!: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  checkedAt!: string;

  @ApiProperty({ example: false })
  cached!: boolean;

  @ApiProperty({ type: () => [DependencyCheckDto] })
  checks!: DependencyCheckDto[];
}

export class LivenessDto {
  @ApiProperty({ enum: ['ok'], example: 'ok' })
  status!: 'ok';

  @ApiProperty({ enum: ['api', 'scheduler', 'worker'], example: 'api' })
  service!: 'api' | 'scheduler' | 'worker';

  @ApiProperty({ example: 'development' })
  environment!: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  timestamp!: string;

  @ApiProperty({ example: 42.17 })
  uptimeSeconds!: number;

  @ApiProperty({ example: 12345 })
  pid!: number;
}

export class ReadinessDto {
  @ApiProperty({ enum: ['ready', 'not_ready'], example: 'ready' })
  status!: 'ready' | 'not_ready';

  @ApiProperty({ enum: ['api', 'scheduler', 'worker'], example: 'api' })
  service!: 'api' | 'scheduler' | 'worker';

  @ApiProperty({ example: 'development' })
  environment!: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  timestamp!: string;

  @ApiProperty({ example: 42.17 })
  uptimeSeconds!: number;

  @ApiProperty({ type: DependencyReportDto })
  dependencies!: DependencyReportDto;
}
