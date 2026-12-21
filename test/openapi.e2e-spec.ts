import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withErrorResponses } from '../src/bootstrap/configure-app.js';
import { TestApp } from './support/test-app.js';

describe('OpenAPI document (e2e)', () => {
  const t = new TestApp();
  let doc: OpenAPIObject;

  beforeAll(async () => {
    await t.start();
    doc = withErrorResponses(
      SwaggerModule.createDocument(t.app, new DocumentBuilder().setTitle('test').setVersion('1').addBearerAuth().build()),
    );
  });

  afterAll(async () => {
    await t.stop();
  });

  const response = (path: string, method: 'get' | 'post' | 'patch', status: string) =>
    (doc.paths[path]?.[method]?.responses as Record<string, { content?: Record<string, { schema?: Record<string, unknown> }> }>)?.[
      status
    ]?.content?.['application/json']?.schema;

  it('documents response bodies for the frontend list and detail routes', () => {
    const vehiclePage = response('/api/v1/vehicles', 'get', '200') as { properties: Record<string, unknown> };
    expect(Object.keys(vehiclePage.properties)).toEqual(expect.arrayContaining(['items', 'nextCursor', 'total', 'page']));
    const vehicle = (vehiclePage.properties['items'] as { items: { properties: Record<string, unknown> } }).items;
    expect(Object.keys(vehicle.properties)).toEqual(
      expect.arrayContaining(['stockId', 'auctionCondition', 'firstRegistration', 'totalBuyPriceNZD', 'memo']),
    );

    expect(response('/api/v1/purchases/buy-now', 'post', '201')).toBeDefined();
    expect(response('/api/v1/purchases/counts', 'get', '200')).toBeDefined();
    expect(response('/api/v1/dealers', 'get', '200')).toBeDefined();
    expect(response('/api/v1/users/me', 'get', '200')).toBeDefined();
    expect(response('/api/v1/search', 'get', '200')).toBeDefined();
    expect(response('/api/v1/vehicles/photo-uploads', 'post', '201')).toBeDefined();

    const summary = response('/api/v1/dashboard/summary', 'get', '200') as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(summary.required).toContain('members');
    expect(summary.properties['members']).toMatchObject({
      type: 'object',
      required: ['total', 'active', 'restricted', 'suspended'],
      additionalProperties: false,
    });
    expect(summary.properties['members']).toEqual(
      expect.objectContaining({ additionalProperties: (summary.properties['inventory'] as { additionalProperties: unknown }).additionalProperties }),
    );
  });

  it('documents the request bodies and the shared error shape on every route', () => {
    const buyNow = doc.paths['/api/v1/purchases/buy-now']?.post;
    expect(buyNow?.requestBody).toBeDefined();
    expect(doc.components?.schemas?.['ErrorResponse']).toMatchObject({
      properties: { statusCode: expect.anything(), error: expect.anything(), message: expect.anything(), requestId: expect.anything() },
    });
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const [method, operation] of Object.entries(item)) {
        if (operation && typeof operation === 'object' && 'responses' in operation) {
          expect({ route: `${method} ${path}`, hasDefault: 'default' in (operation.responses as object) }).toEqual({
            route: `${method} ${path}`,
            hasDefault: true,
          });
        }
      }
    }
  });

  it('gives every route that returns a body a response schema', () => {
    const missing: string[] = [];
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const [method, operation] of Object.entries(item)) {
        if (!operation || typeof operation !== 'object' || !('responses' in operation)) continue;
        const responses = operation.responses as Record<string, { content?: Record<string, { schema?: unknown }> }>;
        const success = Object.keys(responses).filter((code) => /^2\d\d$/.test(code));
        if (success.includes('204')) continue;
        const hasSchema = (code: string) => Object.values(responses[code]?.content ?? {}).some((media) => media?.schema);
        if (!success.some(hasSchema)) {
          missing.push(`${method.toUpperCase()} ${path}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
