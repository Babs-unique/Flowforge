import { ApiProperty } from '@nestjs/swagger';

export class ErrorResponseDto {
  @ApiProperty({ example: 400, description: 'HTTP status code.' })
  statusCode!: number;

  @ApiProperty({
    example: false,
    description: 'Always false for error responses.',
  })
  success!: boolean;

  @ApiProperty({ example: 'Bad Request', description: 'HTTP status label.' })
  error!: string;

  @ApiProperty({
    example: ['organizationId must be a UUID'],
    description:
      'Safe, human-readable error message or list of validation messages.',
    oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
  })
  message!: string | string[];

  @ApiProperty({
    required: false,
    example: '4c2f1d0a-5e6b-4a7c-8d9e-0f1a2b3c4d5e',
    description: 'Request correlation identifier when available.',
  })
  requestId?: string;
}
