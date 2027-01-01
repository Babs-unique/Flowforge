import type { INestApplication } from '@nestjs/common';
import {
  DocumentBuilder,
  SwaggerModule,
  type OpenAPIObject,
} from '@nestjs/swagger';
import { ACCESS_COOKIE_NAME } from '../auth/services/auth.cookies.js';
import {
  ACCESS_COOKIE_SECURITY_NAME,
  OPENAPI_DOCS_PATH,
  OPENAPI_TAGS,
} from './openapi.constants.js';
import { openApiModels } from './schemas/index.js';

export function buildOpenApiConfig() {
  return new DocumentBuilder()
    .setTitle('FlowForge API')
    .setDescription(
      [
        'FlowForge is developer infrastructure for orchestrating complete, multi-step background workflows. Define versioned task graphs and dependencies; FlowForge coordinates task readiness, distributed dispatch and execution, retries, approvals, and recovery.',
        '',
        'FlowForge is not a generic job queue or cron manager: PostgreSQL is the source of truth for workflow and execution state, while Redis/BullMQ transports task messages. The API, scheduler, and worker run as separate NestJS processes.',
        '',
        '## Response envelope',
        'JSON API endpoints return `{ "statusCode": number, "success": true, "data": ... }` on success.',
        'Errors return `{ "statusCode": number, "success": false, "error": string, "message": string | string[], "requestId"?: string }`.',
        'Operational `/health*` and `/metrics` endpoints intentionally bypass the API envelope.',
        '',
        '## Authentication',
        'Obtain sessions via `POST /auth/register` or `POST /auth/login`. The API sets an HttpOnly `flowforge_access` cookie (path `/`) and an HttpOnly `flowforge_refresh` cookie (path `/auth`).',
        'Send the access cookie with protected requests. Rotate refresh tokens with `POST /auth/refresh`; reusing an old refresh token revokes the session.',
        'State-changing requests in production must include an `Origin` header matching `CORS_ORIGINS`.',
        '',
        '## Authorization and tenant isolation',
        'Organization-scoped routes require membership. Non-members receive `404` instead of `403` to prevent tenant enumeration.',
        'Definition edits, execution controls, and approval decisions require `OWNER` or `ADMIN`; `MEMBER` can read organization resources and start executions.',
        '',
        '## Pagination, filtering, and cursors',
        'List endpoints use 1-based `page` and bounded `limit` query parameters and return `{ data, page, limit, total, totalPages }`.',
        'Execution events additionally support `order=asc|desc` and keyset `cursor` pagination. When `cursor` is supplied, `page` is ignored and `nextCursor`/`hasMore` drive continuation; `total` remains the full execution event count.',
        'Validation failures return `400`. Unknown query fields are rejected.',
      ].join('\n'),
    )
    .setVersion('1.0')
    .addTag(OPENAPI_TAGS[0].name, OPENAPI_TAGS[0].description)
    .addTag(OPENAPI_TAGS[1].name, OPENAPI_TAGS[1].description)
    .addTag(OPENAPI_TAGS[2].name, OPENAPI_TAGS[2].description)
    .addTag(OPENAPI_TAGS[3].name, OPENAPI_TAGS[3].description)
    .addTag(OPENAPI_TAGS[4].name, OPENAPI_TAGS[4].description)
    .addTag(OPENAPI_TAGS[5].name, OPENAPI_TAGS[5].description)
    .addTag(OPENAPI_TAGS[6].name, OPENAPI_TAGS[6].description)
    .addTag(OPENAPI_TAGS[7].name, OPENAPI_TAGS[7].description)
    .addTag(OPENAPI_TAGS[8].name, OPENAPI_TAGS[8].description)
    .addCookieAuth(
      ACCESS_COOKIE_NAME,
      {
        type: 'apiKey',
        in: 'cookie',
        name: ACCESS_COOKIE_NAME,
        description:
          'HttpOnly JWT access cookie issued by /auth/register, /auth/login, or /auth/refresh.',
      },
      ACCESS_COOKIE_SECURITY_NAME,
    )
    .build();
}

export function createOpenApiDocument(app: INestApplication): OpenAPIObject {
  return SwaggerModule.createDocument(app, buildOpenApiConfig(), {
    extraModels: openApiModels,
  });
}

export function setupOpenApi(app: INestApplication): OpenAPIObject {
  const document = createOpenApiDocument(app);
  SwaggerModule.setup(OPENAPI_DOCS_PATH, app, document, {
    customSiteTitle: 'FlowForge API Docs',
    swaggerOptions: {
      persistAuthorization: true,
      operationsSorter: 'method',
      tagsSorter: 'alpha',
    },
  });
  return document;
}
