import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AppService } from './app.service.js';
import {
  ApiEnvelopeResponse,
  ApiOperationDoc,
  ApiStandardErrors,
} from './openapi/decorators.js';

@ApiTags('system')
@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  @ApiOperationDoc(
    'Service smoke check',
    'Returns a static welcome string wrapped in the standard response envelope. Useful for connectivity checks and Postman collection setup.',
  )
  @ApiEnvelopeResponse({
    status: 200,
    description: 'API is reachable.',
    schema: { type: 'string' },
    example: 'Welcome to flowforge API!',
  })
  @ApiStandardErrors(429)
  getHello(): string {
    return this.appService.getHello();
  }
}
