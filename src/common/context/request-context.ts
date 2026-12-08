import { AsyncLocalStorage } from 'node:async_hooks';
import type { Principal } from './principal.js';

export interface RequestContextStore {
  readonly requestId: string;
  readonly clientIp: string | null;
  readonly userAgent: string | null;
  principal: Principal | null;
}

/**
 * Per-request context propagated through async calls (AsyncLocalStorage).
 *
 * Set by `RequestContextMiddleware`; the principal is attached by the
 * authentication guard. Lets the database layer apply RLS and the audit log
 * record who/where without threading the request through every service.
 */
export class RequestContext {
  private static readonly storage = new AsyncLocalStorage<RequestContextStore>();

  static run<T>(store: RequestContextStore, callback: () => T): T {
    return this.storage.run(store, callback);
  }

  static current(): RequestContextStore | undefined {
    return this.storage.getStore();
  }

  static principal(): Principal | null {
    return this.storage.getStore()?.principal ?? null;
  }

  static setPrincipal(principal: Principal): void {
    const store = this.storage.getStore();
    if (!store) throw new Error('RequestContext.setPrincipal called outside a request');
    store.principal = principal;
  }
}
