/**
 * Définitions, mapping des collections Zenbase, identifiants cloud déterministes
 * et règles pures d'arbitrage Last-Write-Wins (LWW) pour la synchronisation par table.
 */

export const SYNC_TABLES = [
  { tableName: 'accounts', collectionName: 'oa_accounts' },
  { tableName: 'transactions', collectionName: 'oa_transactions' },
  { tableName: 'shoppingLists', collectionName: 'oa_shopping_lists' },
  { tableName: 'shoppingItems', collectionName: 'oa_shopping_items' },
  { tableName: 'debts', collectionName: 'oa_debts' },
  { tableName: 'settings', collectionName: 'oa_settings' },
  { tableName: 'categories', collectionName: 'oa_categories' },
  { tableName: 'productPrices', collectionName: 'oa_product_prices' },
  { tableName: 'wishlistCategories', collectionName: 'oa_wishlist_categories' },
  { tableName: 'wishlistItems', collectionName: 'oa_wishlist_items' },
] as const;

export type SyncTableName = (typeof SYNC_TABLES)[number]['tableName'];
export type SyncCollectionName = (typeof SYNC_TABLES)[number]['collectionName'];

export const SYNC_DELETIONS_COLLECTION = 'oa_sync_deletions' as const;
export const LEGACY_SYNC_SNAPSHOTS_COLLECTION = 'user_sync_snapshots' as const;

export const TABLE_TO_COLLECTION: Record<SyncTableName, SyncCollectionName> = {
  accounts: 'oa_accounts',
  transactions: 'oa_transactions',
  shoppingLists: 'oa_shopping_lists',
  shoppingItems: 'oa_shopping_items',
  debts: 'oa_debts',
  settings: 'oa_settings',
  categories: 'oa_categories',
  productPrices: 'oa_product_prices',
  wishlistCategories: 'oa_wishlist_categories',
  wishlistItems: 'oa_wishlist_items',
};

export const COLLECTION_TO_TABLE: Record<SyncCollectionName, SyncTableName> = {
  oa_accounts: 'accounts',
  oa_transactions: 'transactions',
  oa_shopping_lists: 'shoppingLists',
  oa_shopping_items: 'shoppingItems',
  oa_debts: 'debts',
  oa_settings: 'settings',
  oa_categories: 'categories',
  oa_product_prices: 'productPrices',
  oa_wishlist_categories: 'wishlistCategories',
  oa_wishlist_items: 'wishlistItems',
};

const SYNC_TABLE_NAME_SET = new Set<string>(SYNC_TABLES.map((t) => t.tableName));

export function isSyncTableName(value: unknown): value is SyncTableName {
  return typeof value === 'string' && SYNC_TABLE_NAME_SET.has(value);
}

export function getTableNameForCollection(collection: string): SyncTableName | null {
  return (COLLECTION_TO_TABLE as Record<string, SyncTableName | undefined>)[collection] ?? null;
}

export type SyncOutboxOp = 'upsert' | 'delete';

export interface SyncOutboxItem {
  /** Clé composite `${tableName}:${localId}` pour coalescer automatiquement les écritures */
  key: string;
  tableName: SyncTableName;
  localId: string;
  op: SyncOutboxOp;
  updatedAt: string;
  attempts: number;
  lastError?: string;
}

export interface SyncMetaRecord {
  id: string;
  value: unknown;
  updatedAt: string;
}

export interface CloudEntityDoc<T = Record<string, unknown> & { id: string }> {
  user_id: string;
  table_name: SyncTableName;
  local_id: string;
  device_id: string;
  client_updated_at: string;
  synced_at: string;
  record: T;
}

export interface CloudDeletionDoc {
  user_id: string;
  table_name: SyncTableName;
  local_id: string;
  cloud_doc_id: string;
  deleted_at: string;
  device_id: string;
}

export interface CloudSyncCounts {
  accounts: number;
  transactions: number;
  shoppingLists: number;
  shoppingItems: number;
  debts: number;
  wishlistItems: number;
  categories: number;
  productPrices: number;
}

export interface CloudSyncMeta {
  syncedAt: string;
  deviceId: string;
  counts: CloudSyncCounts;
}

export function makeOutboxKey(tableName: SyncTableName, localId: string): string {
  return `${tableName}:${localId}`;
}

export function coalesceOutboxEntry(
  existing: SyncOutboxItem | undefined,
  tableName: SyncTableName,
  localId: string,
  op: SyncOutboxOp,
  updatedAt: string,
): SyncOutboxItem {
  const key = makeOutboxKey(tableName, localId);
  if (existing && parseTimestampMs(existing.updatedAt) > parseTimestampMs(updatedAt)) {
    return existing;
  }
  return {
    key,
    tableName,
    localId,
    op,
    updatedAt,
    attempts: 0,
    lastError: undefined,
  };
}

export function parseTimestampMs(iso: string | undefined | null): number {
  if (!iso || typeof iso !== 'string') return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export type SyncTimestampedRecord = {
  updatedAt?: unknown;
  createdAt?: unknown;
};

export function getRecordUpdatedAt(record: SyncTimestampedRecord | Record<string, unknown> | undefined | null): string {
  if (!record || typeof record !== 'object') return '1970-01-01T00:00:00.000Z';
  const rec = record as SyncTimestampedRecord;
  if (typeof rec.updatedAt === 'string' && rec.updatedAt.trim().length > 0) {
    return rec.updatedAt;
  }
  if (typeof rec.createdAt === 'string' && rec.createdAt.trim().length > 0) {
    return rec.createdAt;
  }
  return '1970-01-01T00:00:00.000Z';
}

export type IncomingUpsertDecision = 'apply' | 'skip_local_newer' | 'skip_outbox_newer';

export function resolveIncomingUpsert(params: {
  remoteUpdatedAt: string;
  localRecord?: SyncTimestampedRecord | Record<string, unknown> | null;
  pendingOutbox?: SyncOutboxItem | null;
}): IncomingUpsertDecision {
  const remoteMs = parseTimestampMs(params.remoteUpdatedAt);

  if (params.pendingOutbox) {
    const outboxMs = parseTimestampMs(params.pendingOutbox.updatedAt);
    if (outboxMs > remoteMs) {
      return 'skip_outbox_newer';
    }
  }

  if (params.localRecord) {
    const localMs = parseTimestampMs(getRecordUpdatedAt(params.localRecord));
    if (localMs > remoteMs) {
      return 'skip_local_newer';
    }
  }

  return 'apply';
}

export type IncomingDeletionDecision = 'delete' | 'skip_local_newer' | 'skip_outbox_newer';

export function resolveIncomingDeletion(params: {
  remoteDeletedAt: string;
  localRecord?: SyncTimestampedRecord | Record<string, unknown> | null;
  pendingOutbox?: SyncOutboxItem | null;
}): IncomingDeletionDecision {
  const deletedMs = parseTimestampMs(params.remoteDeletedAt);

  if (params.pendingOutbox && params.pendingOutbox.op === 'upsert') {
    const outboxMs = parseTimestampMs(params.pendingOutbox.updatedAt);
    if (outboxMs > deletedMs) {
      return 'skip_outbox_newer';
    }
  }

  if (params.localRecord) {
    const localMs = parseTimestampMs(getRecordUpdatedAt(params.localRecord));
    if (localMs > deletedMs) {
      return 'skip_local_newer';
    }
  }

  return 'delete';
}

// ============================================================================
// SHA-256 pur JS synchrone -> UUIDv5 déterministe
// Garantit un format UUID RFC 4122 standard (36 caractères), 100 % synchrone,
// disponible même hors HTTPS (LAN / tests Node) et sans collision entre comptes.
// ============================================================================

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8Bytes(str: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str);
  }
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(++i);
      code = 0x10000 + (((code & 0x3ff) << 10) | (next & 0x3ff));
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(bytes);
}

function sha256Bytes(input: string): Uint8Array {
  const msg = utf8Bytes(input);
  const bitLen = msg.length * 8;
  const paddedLen = Math.ceil((msg.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(msg);
  padded[msg.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

function bytesToDeterministicUuidV5(digest: Uint8Array): string {
  const b = digest.slice(0, 16);
  // RFC 4122 version 5 + variant 1
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Génère un identifiant UUID déterministe unique pour un enregistrement d'un utilisateur dans une table donnée.
 * Évite toute collision entre utilisateurs sur les IDs déterministes locaux (`default_config`, `cat_exp_1`, etc.).
 */
export function makeCloudDocId(userId: string, tableName: SyncTableName, localId: string): string {
  return bytesToDeterministicUuidV5(sha256Bytes(`offaccount:v1:entity:${userId}:${tableName}:${localId}`));
}

/**
 * Génère un identifiant UUID déterministe pour l'entrée de suppression dans `oa_sync_deletions`.
 */
export function makeDeletionCloudDocId(userId: string, tableName: SyncTableName, localId: string): string {
  return bytesToDeterministicUuidV5(sha256Bytes(`offaccount:v1:delete:${userId}:${tableName}:${localId}`));
}
