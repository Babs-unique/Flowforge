import type { Type } from '@nestjs/common';
import { applyDecorators } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
} from '@nestjs/swagger';
import {
  ACCESS_COOKIE_SECURITY_NAME,
  OPENAPI_TAGS,
  UUID_EXAMPLE,
} from './openapi.constants.js';
import {
  ErrorResponseDto,
  arraySchema,
  envelopePageSchema,
  envelopeSchema,
  pageSchema,
  schemaRef,
  type OpenApiSchema,
} from './schemas/index.js';

const ERROR_DESCRIPTIONS: Record<number, string> = {
  400: 'Validation error, malformed UUID/query, or invalid request body.',
  401: 'Missing, invalid, expired, or revoked authentication session.',
  403: 'Forbidden by organization role or untrusted request origin.',
  404: 'Resource not found or not visible inside this organization/tenant.',
  409: 'Conflict with current resource state (duplicate, immutable, or invalid lifecycle transition).',
  413: 'Request body exceeds the configured size limit.',
  422: 'Workflow definition is not publishable (invalid dependency graph or cycle).',
  429: 'Rate limit exceeded. Retry after the throttling window.',
  500: 'Unexpected server error. Internal details are not exposed.',
  503: 'Dependency unavailable or process is draining.',
};

export function ApiTag(name: (typeof OPENAPI_TAGS)[number]['name']) {
  const tag = OPENAPI_TAGS.find((candidate) => candidate.name === name);
  if (!tag) throw new Error(`Unknown OpenAPI tag: ${name}`);
  return ApiOperation({ tags: [name] });
}

export function ApiSessionCookie() {
  return applyDecorators(
    ApiCookieAuth(ACCESS_COOKIE_SECURITY_NAME),
  );
}

export function ApiOperationDoc(summary: string, description: string) {
  return ApiOperation({ summary, description });
}

export function ApiUuidParam(name: string, description: string) {
  return ApiParam({
    name,
    description,
    format: 'uuid',
    example: UUID_EXAMPLE,
    schema: { type: 'string', format: 'uuid' },
  });
}

export function ApiEnvelopeResponse(options: {
  status?: number;
  description: string;
  model?: Type<unknown>;
  schema?: OpenApiSchema;
  isArray?: boolean;
  example?: unknown;
  headers?: Record<string, { description: string; schema?: OpenApiSchema }>;
}) {
  const status = options.status ?? 200;
  const dataSchema = options.model
    ? schemaRef(options.model)
    : options.schema ?? { type: 'object' };
  const schema = envelopeSchema(
    options.isArray ? arraySchema(dataSchema) : dataSchema,
    status,
  );
  if (options.example !== undefined) {
    schema.example = {
      statusCode: status,
      success: true,
      data: options.example,
    };
  }
  return ApiResponse({
    status,
    description: options.description,
    schema,
    ...(options.headers ? { headers: options.headers } : {}),
  });
}

export const AUTH_COOKIE_HEADERS = {
  'Set-Cookie': {
    description:
      'Sets HttpOnly flowforge_access (path /) and flowforge_refresh (path /auth) cookies. Secure is enabled in production; SameSite follows COOKIE_SAME_SITE.',
    schema: { type: 'string' },
  },
};

export const CLEAR_COOKIE_HEADERS = {
  'Set-Cookie': {
    description:
      'Clears flowforge_access (path /) and flowforge_refresh (path /auth) cookies.',
    schema: { type: 'string' },
  },
};

export function ApiEnvelopePageResponse(options: {
  description: string;
  itemModel: Type<unknown>;
  example?: { page?: number; limit?: number; total?: number };
}) {
  const schema = envelopePageSchema(schemaRef(options.itemModel), options.example);
  return ApiResponse({
    status: 200,
    description: options.description,
    schema,
  });
}

export function ApiPageResponseSchema(
  itemSchema: OpenApiSchema,
  example?: { page?: number; limit?: number; total?: number },
): OpenApiSchema {
  return pageSchema(itemSchema, example);
}

export function ApiEmptyResponse(status: number, description: string) {
  return ApiResponse({ status, description });
}

export function ApiStandardErrors(...statuses: number[]) {
  return applyDecorators(
    ...statuses.map((status) =>
      ApiResponse({
        status,
        description: ERROR_DESCRIPTIONS[status] ?? 'Error response.',
        schema: schemaRef(ErrorResponseDto),
      }),
    ),
  );
}

export function ApiValidationAndAuthErrors() {
  return ApiStandardErrors(400, 401, 403, 429);
}

export function ApiProtectedErrors(...extra: number[]) {
  return ApiStandardErrors(401, 403, 429, ...extra);
}
