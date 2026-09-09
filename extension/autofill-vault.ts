import type { ValueRef } from './autofill-protocol';

/**
 * Background-only store of the personal values the user typed into the popup, keyed by opaque
 * ref. Multi-field analogue of task.ts: each ref resolves at most once, the whole vault
 * expires, and it is wiped on finish / cancel / popup disconnect. The values never leave the
 * extension -- the planner only ever sees the refs.
 */
export class AutofillVault {
  private values: Map<ValueRef, string>;
  private used = new Set<ValueRef>();
  private expiresAt: number;

  constructor(entries: Array<[ValueRef, string]>, ttlMs = 60_000) {
    this.values = new Map(entries.filter(([, v]) => typeof v === 'string' && v.trim() !== ''));
    this.expiresAt = Date.now() + ttlMs;
  }

  availableKinds(refToKind: (ref: ValueRef) => string): string[] {
    return [...this.values.keys()].map(refToKind);
  }

  has(ref: ValueRef): boolean {
    return this.values.has(ref) && !this.used.has(ref);
  }

  /** One-use: a ref resolves at most once for the lifetime of this vault. */
  resolve(ref: ValueRef): string {
    if (Date.now() >= this.expiresAt) throw new Error('Vault expired');
    if (this.used.has(ref)) throw new Error('Value already resolved');
    const value = this.values.get(ref);
    if (value === undefined) throw new Error('Unknown value reference');
    this.used.add(ref);
    return value;
  }

  clear(): void {
    this.values.clear();
    this.used.clear();
    this.expiresAt = 0;
  }
}
