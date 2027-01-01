import type { Type } from '@nestjs/common';
import { getSchemaPath } from '@nestjs/swagger';

export type OpenApiSchema = Record<string, unknown>;

export function schemaRef(model: Type<unknown>): OpenApiSchema {
  return { $ref: getSchemaPath(model) };
}

export function envelopeSchema(
  dataSchema: OpenApiSchema,
  statusCode = 200,
): OpenApiSchema {
  return {
    type: 'object',
    required: ['statusCode', 'success', 'data'],
    properties: {
      statusCode: { type: 'integer', example: statusCode },
      success: { type: 'boolean', enum: [true], example: true },
      data: dataSchema,
    },
  };
}

export function arraySchema(itemSchema: OpenApiSchema): OpenApiSchema {
  return { type: 'array', items: itemSchema };
}

export function pageSchema(
  itemSchema: OpenApiSchema,
  example: { page?: number; limit?: number; total?: number } = {},
): OpenApiSchema {
  const limit = example.limit ?? 20;
  const total = example.total ?? 2;
  return {
    type: 'object',
    required: ['data', 'page', 'limit', 'total', 'totalPages'],
    properties: {
      data: arraySchema(itemSchema),
      page: { type: 'integer', example: example.page ?? 1 },
      limit: { type: 'integer', example: limit },
      total: { type: 'integer', example: total },
      totalPages: { type: 'integer', example: Math.ceil(total / limit) },
    },
  };
}

export function envelopePageSchema(
  itemSchema: OpenApiSchema,
  example?: { page?: number; limit?: number; total?: number },
): OpenApiSchema {
  return envelopeSchema(pageSchema(itemSchema, example));
}
