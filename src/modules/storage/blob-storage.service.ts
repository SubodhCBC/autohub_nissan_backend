import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  BlobSASPermissions,
  BlobServiceClient,
  generateBlobSASQueryParameters,
  SASProtocol,
  type UserDelegationKey,
} from '@azure/storage-blob';
import { createAzureCredential } from '../../common/azure/azure-credential.js';
import { AppConfig } from '../../config/app-config.js';

export interface SignedUrl {
  readonly url: string;
  readonly expiresAt: Date;
}

/** Refresh the user-delegation key this long before it expires. */
const DELEGATION_KEY_LIFETIME_MS = 60 * 60_000;
const DELEGATION_KEY_REFRESH_MARGIN_MS = 10 * 60_000;
/** Tolerates clock skew between this app and Azure Storage. */
const SAS_CLOCK_SKEW_MS = 60_000;

/**
 * Azure Blob Storage access.
 *
 * Production: Microsoft Entra ID only (ManagedIdentityCredential).
 * Shared keys stay disabled on the account, and download links are
 * *user-delegation* SAS URLs — signed by the identity, read-only, HTTPS-only
 * and short-lived. Local development may use Azurite through a connection string.
 */
@Injectable()
export class BlobStorageService implements OnModuleInit {
  private readonly logger = new Logger(BlobStorageService.name);
  private readonly client: BlobServiceClient;
  private readonly usesEntraAuth: boolean;
  private delegationKey: { readonly key: UserDelegationKey; readonly expiresOn: Date } | null = null;

  constructor(private readonly config: AppConfig) {
    const { accountUrl, connectionString } = config.storage;
    if (accountUrl) {
      this.client = new BlobServiceClient(accountUrl, createAzureCredential(config));
      this.usesEntraAuth = true;
    } else if (connectionString) {
      this.client = BlobServiceClient.fromConnectionString(connectionString);
      this.usesEntraAuth = false;
    } else {
      throw new Error('Blob storage is not configured'); // unreachable: the env schema requires one
    }
  }

  async onModuleInit(): Promise<void> {
    if (this.usesEntraAuth) return; // Azure containers are provisioned by infrastructure-as-code.
    // Local emulator only: create private containers on first run.
    const { quarantineContainer, cleanContainer } = this.config.storage;
    try {
      for (const name of [quarantineContainer, cleanContainer]) {
        await this.client.getContainerClient(name).createIfNotExists();
      }
    } catch (error) {
      if ((error as { code?: string }).code === 'ECONNREFUSED') {
        throw new Error(
          `Blob storage emulator is not reachable at ${this.client.url}. Start Docker Desktop, then run \`docker compose up -d\` to start Azurite.`,
          { cause: error },
        );
      }
      throw error;
    }
    this.logger.warn('Using a storage connection string (local development only)');
  }

  /** Uploads a new blob. Never overwrites: blob names are unique per upload. */
  async upload(container: string, blobName: string, data: Buffer, contentType: string): Promise<void> {
    await this.client
      .getContainerClient(container)
      .getBlockBlobClient(blobName)
      .uploadData(data, {
        blobHTTPHeaders: { blobContentType: contentType, blobContentDisposition: 'attachment' },
        conditions: { ifNoneMatch: '*' },
      });
  }

  /**
   * Releases a scanned blob: copies it from `from` to `to` under the same name,
   * then deletes the source. Idempotent, so a redelivered scan event is harmless:
   * a blob that already reached `to` is not copied again.
   */
  async move(from: string, to: string, blobName: string): Promise<void> {
    const source = this.client.getContainerClient(from).getBlockBlobClient(blobName);
    const target = this.client.getContainerClient(to).getBlockBlobClient(blobName);
    if (!(await target.exists())) {
      const properties = await source.getProperties();
      // Files are at most UPLOAD_MAX_BYTES (≤ 50 MB). A download + upload works
      // with Entra auth on any account; a server-side copy would need a SAS.
      const data = await source.downloadToBuffer();
      await target.uploadData(data, {
        blobHTTPHeaders: {
          blobContentType: properties.contentType,
          blobContentDisposition: properties.contentDisposition ?? 'attachment',
        },
        conditions: { ifNoneMatch: '*' },
      });
    }
    await source.deleteIfExists();
  }

  /** Deletes a blob; a blob that is already gone is not an error. */
  async delete(container: string, blobName: string): Promise<void> {
    await this.client.getContainerClient(container).getBlockBlobClient(blobName).deleteIfExists();
  }

  /** Readiness: the clean container is reachable with the configured identity. */
  async ping(): Promise<void> {
    await this.client.getContainerClient(this.config.storage.cleanContainer).getProperties();
  }

  /**
   * A short-lived URL the browser can PUT one new blob to. Create-only (`c`): it cannot read,
   * list, delete or overwrite, so once the blob exists (and has been checked) it cannot be swapped.
   * A SAS cannot cap the size: the caller checks the blob before using it.
   */
  async createUploadUrl(container: string, blobName: string, options: { ttlSeconds: number }): Promise<SignedUrl> {
    const blob = this.client.getContainerClient(container).getBlobClient(blobName);
    const startsOn = new Date(Date.now() - SAS_CLOCK_SKEW_MS);
    const expiresOn = new Date(Date.now() + options.ttlSeconds * 1000);
    const sasOptions = { containerName: container, blobName, permissions: BlobSASPermissions.parse('c'), startsOn, expiresOn };

    if (!this.usesEntraAuth) {
      const url = await blob.generateSasUrl({ ...sasOptions, protocol: SASProtocol.HttpsAndHttp });
      return { url, expiresAt: expiresOn };
    }
    const sas = generateBlobSASQueryParameters(
      { ...sasOptions, protocol: SASProtocol.Https },
      await this.getDelegationKey(),
      this.client.accountName,
    );
    return { url: `${blob.url}?${sas.toString()}`, expiresAt: expiresOn };
  }

  /** Size and ETag of a blob, or null when it does not exist (yet). */
  async getBlobInfo(container: string, blobName: string): Promise<{ sizeBytes: number; etag: string } | null> {
    try {
      const properties = await this.client.getContainerClient(container).getBlockBlobClient(blobName).getProperties();
      return { sizeBytes: properties.contentLength ?? 0, etag: properties.etag! };
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return null;
      throw error;
    }
  }

  /**
   * Downloads a blob, provided it is still the version with `etag`. The caller has checked its size
   * (`getBlobInfo`) first, so the whole blob fits in memory.
   */
  async download(container: string, blobName: string, etag: string): Promise<Buffer> {
    return this.client
      .getContainerClient(container)
      .getBlockBlobClient(blobName)
      .downloadToBuffer(0, undefined, { conditions: { ifMatch: etag } });
  }

  /**
   * Replaces the headers a browser set on its upload with ones the server chose: the content type
   * detected from the bytes, and `attachment` so the blob is never rendered as a page.
   */
  async setHeaders(container: string, blobName: string, etag: string, contentType: string): Promise<void> {
    await this.client
      .getContainerClient(container)
      .getBlockBlobClient(blobName)
      .setHTTPHeaders({ blobContentType: contentType, blobContentDisposition: 'attachment' }, { conditions: { ifMatch: etag } });
  }

  /** A read-only, short-lived download URL for exactly one blob. */
  async createReadUrl(container: string, blobName: string, options: { ttlSeconds: number; downloadName: string }): Promise<SignedUrl> {
    const blob = this.client.getContainerClient(container).getBlobClient(blobName);
    const startsOn = new Date(Date.now() - SAS_CLOCK_SKEW_MS);
    const expiresOn = new Date(Date.now() + options.ttlSeconds * 1000);
    const sasOptions = {
      containerName: container,
      blobName,
      permissions: BlobSASPermissions.parse('r'),
      startsOn,
      expiresOn,
      contentDisposition: contentDispositionFor(options.downloadName),
    };

    if (!this.usesEntraAuth) {
      const url = await blob.generateSasUrl({ ...sasOptions, protocol: SASProtocol.HttpsAndHttp });
      return { url, expiresAt: expiresOn };
    }

    const sas = generateBlobSASQueryParameters(
      { ...sasOptions, protocol: SASProtocol.Https },
      await this.getDelegationKey(),
      this.client.accountName,
    );
    return { url: `${blob.url}?${sas.toString()}`, expiresAt: expiresOn };
  }

  private async getDelegationKey(): Promise<UserDelegationKey> {
    const now = Date.now();
    if (this.delegationKey && this.delegationKey.expiresOn.getTime() - now > DELEGATION_KEY_REFRESH_MARGIN_MS) {
      return this.delegationKey.key;
    }
    const startsOn = new Date(now - SAS_CLOCK_SKEW_MS);
    const expiresOn = new Date(now + DELEGATION_KEY_LIFETIME_MS);
    const key = await this.client.getUserDelegationKey(startsOn, expiresOn);
    this.delegationKey = { key, expiresOn };
    return key;
  }
}

/** RFC 6266 attachment header that is safe for any file name. */
function contentDispositionFor(fileName: string): string {
  const asciiFallback = fileName.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}
