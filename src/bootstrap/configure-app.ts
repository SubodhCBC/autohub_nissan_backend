import { RequestMethod, StandardSchemaValidationPipe, VersioningType } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { AllExceptionsFilter } from '../common/http/all-exceptions.filter.js';
import { requestContextMiddleware } from '../common/http/request-context.middleware.js';
import { AppConfig } from '../config/app-config.js';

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
  app.useBodyParser('json', { limit: '100kb' });

  app.enableCors({
    origin: [...config.http.corsAllowedOrigins],
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    allowedHeaders: ['Authorization', 'Content-Type', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id', 'Retry-After'],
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
    SwaggerModule.setup('docs', app, () => SwaggerModule.createDocument(app, document));
  }
}
