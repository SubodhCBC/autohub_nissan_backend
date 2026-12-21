import { RequestMethod, StandardSchemaValidationPipe, VersioningType } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { toOpenApiSchema } from '../common/openapi/api-responses.js';
import { errorResponseSchema } from '../common/openapi/response-schemas.js';
import cookieParser from 'cookie-parser';
import { json } from 'express';
import helmet from 'helmet';
import { AllExceptionsFilter } from '../common/http/all-exceptions.filter.js';
import { requestContextMiddleware } from '../common/http/request-context.middleware.js';
import { AppConfig } from '../config/app-config.js';

/** Routes whose JSON body may be up to 10 MB (the vehicle list import). */
const LARGE_JSON_ROUTES = ['/api/v1/vehicle-imports/extract', '/api/v1/vehicle-imports/commit'];

/**
 * HTTP hardening and routing, shared by `main.ts` and the e2e tests so both
 * exercise exactly the same pipeline.
 */
export function configureApp(app: NestExpressApplication): void {
  const config = app.get(AppConfig);

  // Behind Front Door / Container Apps ingress: trust exactly the configured hops.
  app.set('trust proxy', config.http.trustProxyHops > 0 ? config.http.trustProxyHops : false);

  app.use(requestContextMiddleware(config));
  app.use(
    helmet({
      // A JSON API never serves active content. Swagger UI (dev only) needs the defaults.
      contentSecurityPolicy: config.http.apiDocsEnabled
        ? undefined
        : { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      crossOriginResourcePolicy: { policy: 'same-site' },
      hsts: { maxAge: 31_536_000, includeSubDomains: true },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );
  app.use(cookieParser());

  // JSON only, small bodies. Multipart is handled (with its own limits) by multer on upload routes.
  // The vehicle list import sends a whole file's rows as JSON (up to 2,000 rows): these two routes
  // take up to 10 MB, parsed here first so the global parser skips them.
  app.use(LARGE_JSON_ROUTES, json({ limit: '10mb' }));
  app.useBodyParser('json', { limit: '100kb' });

  app.enableCors({
    origin: [...config.http.corsAllowedOrigins],
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    allowedHeaders: ['Authorization', 'Content-Type', 'X-Request-Id', 'Idempotency-Key'],
    exposedHeaders: ['X-Request-Id', 'Retry-After', 'Content-Disposition', 'Idempotent-Replayed'],
    maxAge: 600,
  });

  app.setGlobalPrefix('api', {
    exclude: [
      { path: 'health', method: RequestMethod.GET },
      { path: 'ready', method: RequestMethod.GET },
    ],
  });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

  app.useGlobalPipes(new StandardSchemaValidationPipe());
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();

  if (config.http.apiDocsEnabled && !config.isProduction) {
    const document = new DocumentBuilder()
      .setTitle('AutoHub Dealer Order Platform API')
      .setVersion('1')
      .addBearerAuth()
      .build();
    SwaggerModule.setup('docs', app, () => withErrorResponses(SwaggerModule.createDocument(app, document)));
  }
}

/**
 * Every route answers errors in one shape (`AllExceptionsFilter`): add it once as a component and
 * as each operation's `default` response.
 */
type ComponentSchema = NonNullable<NonNullable<OpenAPIObject['components']>['schemas']>[string];

export function withErrorResponses(document: OpenAPIObject): OpenAPIObject {
  document.components = {
    ...document.components,
    schemas: { ...document.components?.schemas, ErrorResponse: toOpenApiSchema(errorResponseSchema) as ComponentSchema },
  };
  const errorResponse = {
    description: 'Error: `{ statusCode, error, message, requestId }`',
    content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } },
  };
  for (const path of Object.values(document.paths)) {
    for (const operation of Object.values(path)) {
      if (operation && typeof operation === 'object' && 'responses' in operation) {
        const responses = (operation as { responses: Record<string, unknown> }).responses;
        responses['default'] ??= errorResponse;
      }
    }
  }
  return document;
}
