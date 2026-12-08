/**
 * Azure Monitor (Application Insights) via OpenTelemetry.
 *
 * Loaded BEFORE the application with `node --import ./dist/instrumentation.js`
 * (see `start:prod` and the Dockerfile), so HTTP, PostgreSQL and Azure SDK
 * calls are traced from the first request. Does nothing unless
 * APPLICATIONINSIGHTS_CONNECTION_STRING is set.
 *
 * Telemetry goes to the platform's own Application Insights resource only
 * (AGENTS.md rule 8). Request bodies, headers and query strings are not
 * captured; each request span carries `autohub.request_id` for correlation
 * with logs and the `requestId` shown to users.
 */
import { ManagedIdentityCredential } from '@azure/identity';
import { useAzureMonitor } from '@azure/monitor-opentelemetry';
import { register } from 'node:module';

const connectionString = process.env['APPLICATIONINSIGHTS_CONNECTION_STRING']?.trim();

if (connectionString) {
  // ESM: lets the instrumentations patch modules loaded with `import`.
  register('@opentelemetry/instrumentation/hook.mjs', import.meta.url);

  const clientId = process.env['AZURE_CLIENT_ID']?.trim();
  useAzureMonitor({
    azureMonitorExporterOptions: {
      connectionString,
      // Entra ID auth for ingestion (local auth can be disabled on the resource).
      ...(process.env['NODE_ENV'] === 'production'
        ? { credential: clientId ? new ManagedIdentityCredential({ clientId }) : new ManagedIdentityCredential() }
        : {}),
    },
    instrumentationOptions: {
      http: { enabled: true },
      postgreSql: { enabled: true },
      azureSdk: { enabled: true },
      mongoDb: { enabled: false },
      mySql: { enabled: false },
      redis: { enabled: false },
      redis4: { enabled: false },
    },
  });
}
