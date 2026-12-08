import { DefaultAzureCredential, ManagedIdentityCredential, type TokenCredential } from '@azure/identity';
import type { AppConfig } from '../../config/app-config.js';

/**
 * The Microsoft Entra credential for Azure SDK clients (Blob Storage, Communication Services).
 *
 * Production uses the Container App's managed identity ONLY. DefaultAzureCredential
 * would also try environment variables, workload identity, CLI and developer
 * logins, so a stray credential on the host could silently be used instead.
 * Local development keeps DefaultAzureCredential (Azure CLI / VS Code sign-in).
 */
export function createAzureCredential(config: AppConfig): TokenCredential {
  if (!config.isProduction) return new DefaultAzureCredential();
  const clientId = config.azure.managedIdentityClientId;
  return clientId ? new ManagedIdentityCredential({ clientId }) : new ManagedIdentityCredential();
}
