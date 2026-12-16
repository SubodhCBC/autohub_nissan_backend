import { applyDecorators } from '@nestjs/common';
import { ApiAcceptedResponse, ApiCreatedResponse, ApiOkResponse } from '@nestjs/swagger';
import { z } from 'zod';

type OpenApiSchema = Parameters<typeof ApiOkResponse>[0] extends infer O ? (O extends { schema?: infer S } ? S : never) : never;

/** The OpenAPI 3.0 form of a Zod schema (the JSON the API sends). */
export function toOpenApiSchema(schema: z.ZodType): OpenApiSchema {
  const { $schema: _ignored, ...json } = z.toJSONSchema(schema, {
    target: 'openapi-3.0',
    io: 'output',
    unrepresentable: 'any',
  }) as Record<string, unknown>;
  return json as OpenApiSchema;
}

/** 200 with this body. */
export const ApiOk = (schema: z.ZodType, description = 'OK') =>
  applyDecorators(ApiOkResponse({ description, schema: toOpenApiSchema(schema) }));

/** 201 with this body. */
export const ApiCreated = (schema: z.ZodType, description = 'Created') =>
  applyDecorators(ApiCreatedResponse({ description, schema: toOpenApiSchema(schema) }));

/** 202 with this body. */
export const ApiAccepted = (schema: z.ZodType, description = 'Accepted') =>
  applyDecorators(ApiAcceptedResponse({ description, schema: toOpenApiSchema(schema) }));

/** 200 with a CSV download (`Content-Disposition: attachment`). */
export const ApiCsv = (description: string) =>
  applyDecorators(
    ApiOkResponse({ description, content: { 'text/csv': { schema: { type: 'string', format: 'binary' } } } }),
  );
