import type { ZenbaseDocument, ZenbaseRealtimeDbEvent, ZenbaseUser } from '@hacp0012/zenbase-sdk';
import { createDefaultCategories, db } from '../db/database';
import { requireZenbase, ZENBASE_CONFIG } from '../lib/zenbase';
import {
  mergeDatabases,
  type MergeResult,
  type P2PSyncPayload,
} from '../utils/mergeDatabases';
import {
  bindLocalDataOwner,
  CLOUD_OWNER_SETTING_ID,
  getEffectiveLocalOwnerId,
  hasLocalBusinessData,
} from './accountIsolation';
import {
  DELETED_CHECK_KEY_PREFIX,
  PROFILE_CACHE_KEY_PREFIX,
  runWithoutDirtyTracking,
  SYNC_CACHE_KEY_PREFIX,
  SYSTEM_SETTING_IDS,
  writePersistedDirtyFlag,
} from './localMutationTracker';
import {
  getRecordUpdatedAt,
  getTableNameForCollection,
  isSyncTableName,
  LEGACY_SYNC_SNAPSHOTS_COLLECTION,
  makeCloudDocId,
  makeDeletionCloudDocId,
  makeOutboxKey,
  parseTimestampMs,
  resolveIncomingDeletion,
  resolveIncomingUpsert,
  SYNC_DELETIONS_COLLECTION,
  SYNC_TABLES,
  TABLE_TO_COLLECTION,
  type CloudDeletionDoc,
  type CloudEntityDoc,
  type CloudSyncCounts,
  type CloudSyncMeta,
  type SyncOutboxItem,
  type SyncTableName,
} from './syncTypes';
import type {
  Account,
  AppSettings,
  Category,
  Debt,
  ProductPrice,
  ShoppingItem,
  ShoppingList,
  Transaction,
  WishlistCategory,
  WishlistItem,
} from '../types';

export {
  SYNC_DELETIONS_COLLECTION,
  SYNC_TABLES,
  TABLE_TO_COLLECTION,
  type CloudDeletionDoc,
  type CloudEntityDoc,
  type CloudSyncCounts,
  type CloudSyncMeta,
  type SyncTableName,
};

export const PROFILES_COLLECTION = 'user_profiles';
export const DELETED_ACCOUNTS_COLLECTION = 'deleted_accounts';
const DEVICE_ID_STORAGE_KEY = 'offaccount_device_id';

const META_CACHE_TTL_MS = 60_000;
const PROFILE_CACHE_TTL_MS = 15 * 60_000;
const DELETED_CHECK_TTL_MS = 10 * 60_000;
const DELTA_CLOCK_SKEW_MARGIN_MS = 60_000;
const PAGE_SIZE = 500;
const MAX_CONCURRENT_READS = 3;
const MAX_CONCURRENT_WRITES = 2;
const TRANSIENT_RETRY_ATTEMPTS = 3;
const TRANSIENT_RETRY_BASE_DELAY_MS = 350;

export interface LegacySnapshotDoc {
  user_id: string;
  user_email: string;
  version: number;
  device_id: string;
  synced_at: string;
  payload_hash?: string;
  counts?: CloudSyncCounts;
  payload: P2PSyncPayload['data'];
}

export interface UserProfileDoc {
  user_id: string;
  email: string;
  display_name?: string;
  default_currency?: string;
  updated_at?: string;
}

export interface DeletedAccountDoc {
  user_id: string;
  email: string;
  deleted_at: string;
}

interface CachedSyncMetaEntry {
  syncedAt: string;
  deviceId: string;
  counts: CloudSyncCounts;
  cachedAt: number;
}

interface CachedProfileEntry {
  profile: ZenbaseDocument<UserProfileDoc> | null;
  fetchedAt: number;
}

interface CachedDeletedCheckEntry {
  deleted: boolean;
  checkedAt: number;
}

const memorySyncMetaCache = new Map<string, CachedSyncMetaEntry>();
const memoryProfileCache = new Map<string, CachedProfileEntry>();
const memoryDeletedCache = new Map<string, CachedDeletedCheckEntry>();

const inFlightProfileFetches = new Map<
  string,
  Promise<{ profile: ZenbaseDocument<UserProfileDoc> | null; error: string | null }>
>();
const inFlightDeletedChecks = new Map<string, Promise<boolean>>();

// ============================================================================
// Utilitaires généraux, caches & concurrence
// ============================================================================

export function getOrCreateDeviceId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY);
    if (existing) return existing;
    const generated =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `oa_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    return `oa_device_${Date.now().toString(36)}`;
  }
}

export function clearSyncServiceCaches(userId?: string): void {
  if (userId) {
    memorySyncMetaCache.delete(userId);
    memoryProfileCache.delete(userId);
    memoryDeletedCache.delete(userId);
    inFlightProfileFetches.delete(userId);
    inFlightDeletedChecks.delete(userId);
    try {
      localStorage.removeItem(`${SYNC_CACHE_KEY_PREFIX}${userId}`);
    } catch {
      // Ignore storage errors
    }
    try {
      sessionStorage.removeItem(`${PROFILE_CACHE_KEY_PREFIX}${userId}`);
      sessionStorage.removeItem(`${DELETED_CHECK_KEY_PREFIX}${userId}`);
    } catch {
      // Ignore storage errors
    }
    return;
  }

  memorySyncMetaCache.clear();
  memoryProfileCache.clear();
  memoryDeletedCache.clear();
  inFlightProfileFetches.clear();
  inFlightDeletedChecks.clear();
}

function readCachedSyncMetaEntry(userId: string): CachedSyncMetaEntry | null {
  const fromMemory = memorySyncMetaCache.get(userId);
  if (fromMemory) return fromMemory;
  try {
    const raw = localStorage.getItem(`${SYNC_CACHE_KEY_PREFIX}${userId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedSyncMetaEntry;
    if (parsed && typeof parsed.syncedAt === 'string' && parsed.counts) {
      memorySyncMetaCache.set(userId, parsed);
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function writeCachedSyncMetaEntry(userId: string, entry: CachedSyncMetaEntry): void {
  memorySyncMetaCache.set(userId, entry);
  try {
    localStorage.setItem(`${SYNC_CACHE_KEY_PREFIX}${userId}`, JSON.stringify(entry));
  } catch {
    // Ignore storage quota errors
  }
}

export function readCachedCloudMeta(userId: string | undefined): CloudSyncMeta | null {
  if (!userId) return null;
  const cached = readCachedSyncMetaEntry(userId);
  if (!cached) return null;
  return {
    syncedAt: cached.syncedAt,
    deviceId: cached.deviceId,
    counts: cached.counts,
  };
}

function isNotFoundError(error: string | null | undefined): boolean {
  if (!error) return false;
  const lowered = error.toLowerCase();
  return (
    lowered.includes('404') ||
    lowered.includes('not found') ||
    lowered.includes('introuvable') ||
    lowered.includes('n’existe pas') ||
    lowered.includes("n'existe pas")
  );
}

function isTransientServerError(error: string | null | undefined): boolean {
  if (!error) return false;
  const lowered = error.toLowerCase();
  return (
    lowered.includes('server error') ||
    lowered.includes('internal server') ||
    lowered.includes('erreur http 5') ||
    lowered.includes('erreur http 429') ||
    /\b(429|500|502|503|504)\b/.test(lowered) ||
    lowered.includes('too many requests') ||
    lowered.includes('database is locked') ||
    lowered.includes('sqlite_busy') ||
    lowered.includes('timeout') ||
    lowered.includes('timed out') ||
    lowered.includes('aborted') ||
    lowered.includes('failed to fetch') ||
    lowered.includes('networkerror') ||
    lowered.includes('erreur réseau')
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTransientRetry<T extends { error: string | null }>(
  operation: () => Promise<T>,
  maxAttempts = TRANSIENT_RETRY_ATTEMPTS,
): Promise<T> {
  let result = await operation();
  for (let attempt = 1; attempt < maxAttempts; attempt += 1) {
    if (!result.error || !isTransientServerError(result.error)) {
      return result;
    }
    const jitterMs = Math.floor(Math.random() * 150);
    const delayMs = TRANSIENT_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1) + jitterMs;
    await sleep(delayMs);
    result = await operation();
  }
  return result;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await worker(items[current]);
    }
  });

  await Promise.all(runners);
  return results;
}

function createEmptyMergeResult(): MergeResult {
  return {
    added: 0,
    updated: 0,
    deleted: 0,
    tables: {
      accounts: { added: 0, updated: 0, deleted: 0 },
      transactions: { added: 0, updated: 0, deleted: 0 },
      shoppingLists: { added: 0, updated: 0, deleted: 0 },
      shoppingItems: { added: 0, updated: 0, deleted: 0 },
      debts: { added: 0, updated: 0, deleted: 0 },
      settings: { added: 0, updated: 0, deleted: 0 },
      categories: { added: 0, updated: 0, deleted: 0 },
      productPrices: { added: 0, updated: 0, deleted: 0 },
      wishlistCategories: { added: 0, updated: 0, deleted: 0 },
      wishlistItems: { added: 0, updated: 0, deleted: 0 },
    },
  };
}

function recordMergeStat(
  result: MergeResult,
  tableName: SyncTableName,
  kind: 'added' | 'updated' | 'deleted',
): void {
  if (!result.tables[tableName]) {
    result.tables[tableName] = { added: 0, updated: 0, deleted: 0 };
  }
  result.tables[tableName][kind] += 1;
  result[kind] += 1;
}

function filterSyncableRows<T extends { id: string }>(tableName: SyncTableName, rows: T[]): T[] {
  if (tableName !== 'settings') return rows;
  return rows.filter((row) => !SYSTEM_SETTING_IDS.has(row.id));
}

function isSyncableLocalId(tableName: SyncTableName, localId: string): boolean {
  if (!localId) return false;
  if (tableName === 'settings' && SYSTEM_SETTING_IDS.has(localId)) return false;
  return true;
}

// ============================================================================
// Métadonnées de synchro persistées dans Dexie (`db.syncMeta`)
// ============================================================================

function lastPulledMetaId(userId: string): string {
  return `last_pulled_at:${userId}`;
}

function legacyMigratedMetaId(userId: string): string {
  return `legacy_migrated:${userId}`;
}

async function readSyncMetaValue<T>(id: string): Promise<T | null> {
  try {
    const entry = await db.syncMeta.get(id);
    return entry ? (entry.value as T) : null;
  } catch {
    return null;
  }
}

async function writeSyncMetaValue(id: string, value: unknown): Promise<void> {
  try {
    await db.syncMeta.put({
      id,
      value,
      updatedAt: new Date().toISOString(),
    });
  } catch {
    // Ignore IndexedDB meta errors
  }
}

async function computeLocalCounts(): Promise<CloudSyncCounts> {
  const [
    accounts,
    transactions,
    shoppingLists,
    shoppingItems,
    debts,
    wishlistItems,
    categories,
    productPrices,
  ] = await Promise.all([
    db.accounts.count(),
    db.transactions.count(),
    db.shoppingLists.count(),
    db.shoppingItems.count(),
    db.debts.count(),
    db.wishlistItems.count(),
    db.categories.count(),
    db.productPrices.count(),
  ]);
  return {
    accounts,
    transactions,
    shoppingLists,
    shoppingItems,
    debts,
    wishlistItems,
    categories,
    productPrices,
  };
}

/**
 * Garde-fou strict avant toute écriture vers le cloud : vérifie que les données locales
 * n'appartiennent pas à un autre compte que `user.id`.
 */
async function assertLocalOwnershipForPush(user: ZenbaseUser): Promise<string | null> {
  const zb = requireZenbase();
  const cachedUser = zb.auth.getCachedUser();
  if (cachedUser && cachedUser.id !== user.id) {
    return 'Incohérence de session détectée : synchronisation ascendante bloquée par sécurité.';
  }

  const localOwnerId = await getEffectiveLocalOwnerId();
  if (localOwnerId && localOwnerId !== user.id) {
    return 'Les données locales appartiennent à un autre compte. Reconnectez-vous pour isoler votre espace avant de synchroniser.';
  }

  return null;
}

// ============================================================================
// Requêtes paginées & comptage serveur par collection
// ============================================================================

async function fetchAllRecordsForUser<T>(
  collectionName: string,
  userId: string,
  sinceFilter?: { field: string; sinceIso: string },
): Promise<{ records: ZenbaseDocument<T>[]; error: string | null }> {
  const zb = requireZenbase();
  const all: ZenbaseDocument<T>[] = [];
  let offset = 0;

  while (true) {
    const { data, error } = await withTransientRetry(() => {
      let query = zb
        .collection<T>(collectionName)
        .where('user_id', '==', userId);

      if (sinceFilter) {
        query = query.where(sinceFilter.field, '>=', sinceFilter.sinceIso);
      }

      return query
        .orderBy('updated_at', 'asc')
        .limit(PAGE_SIZE)
        .offset(offset)
        .get();
    });

    if (error) {
      return { records: [], error };
    }

    const batch = Array.isArray(data) ? data : [];
    all.push(...batch);
    if (batch.length < PAGE_SIZE) {
      break;
    }
    offset += PAGE_SIZE;
  }

  return { records: all, error: null };
}

export async function fetchCloudTableCounts(
  userId: string,
  options: { force?: boolean; maxAgeMs?: number; deviceId?: string } = {},
): Promise<{ meta: CloudSyncMeta | null; totalCount: number; error: string | null }> {
  const maxAgeMs = options.maxAgeMs ?? META_CACHE_TTL_MS;
  if (!options.force) {
    const cached = readCachedSyncMetaEntry(userId);
    if (cached && Date.now() - cached.cachedAt < maxAgeMs) {
      const totalCached = Object.values(cached.counts).reduce((sum, n) => sum + n, 0);
      return {
        meta: {
          syncedAt: cached.syncedAt,
          deviceId: cached.deviceId,
          counts: cached.counts,
        },
        totalCount: totalCached,
        error: null,
      };
    }
  }

  const zb = requireZenbase();
  const countResults = await runWithConcurrency(
    SYNC_TABLES,
    MAX_CONCURRENT_READS,
    async ({ tableName, collectionName }) => {
      const res = await withTransientRetry(() =>
        zb
          .collection(collectionName)
          .where('user_id', '==', userId)
          .count(),
      );
      return { tableName, count: res.data ?? 0, error: res.error };
    },
  );

  const firstError = countResults.find((r) => r.error)?.error ?? null;
  if (firstError) {
    return { meta: null, totalCount: 0, error: firstError };
  }

  const byTable = new Map<SyncTableName, number>(
    countResults.map((r) => [r.tableName, r.count]),
  );

  const counts: CloudSyncCounts = {
    accounts: byTable.get('accounts') ?? 0,
    transactions: byTable.get('transactions') ?? 0,
    shoppingLists: byTable.get('shoppingLists') ?? 0,
    shoppingItems: byTable.get('shoppingItems') ?? 0,
    debts: byTable.get('debts') ?? 0,
    wishlistItems: byTable.get('wishlistItems') ?? 0,
    categories: byTable.get('categories') ?? 0,
    productPrices: byTable.get('productPrices') ?? 0,
  };

  const totalCount = countResults.reduce((sum, r) => sum + r.count, 0);
  const existingCached = readCachedSyncMetaEntry(userId);
  const lastPulled = await readSyncMetaValue<string>(lastPulledMetaId(userId));
  const syncedAt = lastPulled ?? existingCached?.syncedAt ?? new Date().toISOString();
  const deviceId = options.deviceId ?? existingCached?.deviceId ?? getOrCreateDeviceId();

  if (totalCount > 0) {
    writeCachedSyncMetaEntry(userId, {
      syncedAt,
      deviceId,
      counts,
      cachedAt: Date.now(),
    });
    return {
      meta: { syncedAt, deviceId, counts },
      totalCount,
      error: null,
    };
  }

  return { meta: null, totalCount: 0, error: null };
}

/** Alias conservé pour compatibilité */
export const fetchCloudSnapshotMeta = fetchCloudTableCounts;

// ============================================================================
// Envoi granulaire (Outbox Flush)
// ============================================================================

async function upsertSingleRecordToCloud(
  userId: string,
  deviceId: string,
  tableName: SyncTableName,
  localRecord: Record<string, unknown> & { id: string; updatedAt?: string; createdAt?: string },
): Promise<{ error: string | null }> {
  const zb = requireZenbase();
  const collectionName = TABLE_TO_COLLECTION[tableName];
  const cloudDocId = makeCloudDocId(userId, tableName, localRecord.id);
  const nowIso = new Date().toISOString();
  const clientUpdatedAt = getRecordUpdatedAt(localRecord);

  const doc: CloudEntityDoc = {
    user_id: userId,
    table_name: tableName,
    local_id: localRecord.id,
    device_id: deviceId,
    client_updated_at: clientUpdatedAt,
    synced_at: nowIso,
    record: {
      ...localRecord,
      updatedAt: clientUpdatedAt,
    },
  };

  const { error } = await withTransientRetry(() =>
    zb.collection<CloudEntityDoc>(collectionName).upsert(cloudDocId, doc, true),
  );
  if (error) {
    return { error };
  }
  return { error: null };
}

async function deleteSingleRecordFromCloud(
  userId: string,
  deviceId: string,
  tableName: SyncTableName,
  localId: string,
  deletedAtIso: string,
): Promise<{ error: string | null }> {
  const zb = requireZenbase();
  const collectionName = TABLE_TO_COLLECTION[tableName];
  const cloudDocId = makeCloudDocId(userId, tableName, localId);

  // 1. Hard-delete réel dans la collection métier serveur
  const deleteRes = await withTransientRetry(() => zb.collection(collectionName).delete(cloudDocId));
  if (deleteRes.error && !isNotFoundError(deleteRes.error)) {
    return { error: deleteRes.error };
  }

  // 2. Journaliser la suppression dans `oa_sync_deletions` pour les appareils hors-ligne et le Realtime filtré
  const delCloudId = makeDeletionCloudDocId(userId, tableName, localId);
  const deletionDoc: CloudDeletionDoc = {
    user_id: userId,
    table_name: tableName,
    local_id: localId,
    cloud_doc_id: cloudDocId,
    deleted_at: deletedAtIso,
    device_id: deviceId,
  };

  const tombstoneRes = await withTransientRetry(() =>
    zb
      .collection<CloudDeletionDoc>(SYNC_DELETIONS_COLLECTION)
      .upsert(delCloudId, deletionDoc, true),
  );

  if (tombstoneRes.error) {
    return { error: tombstoneRes.error };
  }

  return { error: null };
}

export interface OutboxFlushResult {
  processed: number;
  upserted: number;
  deleted: number;
  failed: number;
  remaining: number;
  meta: CloudSyncMeta | null;
  error: string | null;
}

/**
 * Vide la file d'attente locale `db.syncOutbox` en envoyant uniquement les éléments
 * créés, modifiés ou supprimés localement vers leurs collections Zenbase respectives.
 */
export async function flushOutboxToCloud(
  user: ZenbaseUser,
  deviceId: string,
): Promise<OutboxFlushResult> {
  const ownershipError = await assertLocalOwnershipForPush(user);
  if (ownershipError) {
    const remaining = await db.syncOutbox.count();
    return {
      processed: 0,
      upserted: 0,
      deleted: 0,
      failed: 0,
      remaining,
      meta: readCachedCloudMeta(user.id),
      error: ownershipError,
    };
  }

  await db.waitForPendingOutboxWrites();
  const pendingItems = await db.syncOutbox.orderBy('updatedAt').toArray();

  if (pendingItems.length === 0) {
    writePersistedDirtyFlag(user.id, false);
    return {
      processed: 0,
      upserted: 0,
      deleted: 0,
      failed: 0,
      remaining: 0,
      meta: readCachedCloudMeta(user.id),
      error: null,
    };
  }

  let upserted = 0;
  let deleted = 0;
  let failed = 0;
  let firstError: string | null = null;

  await runWithConcurrency(pendingItems, MAX_CONCURRENT_WRITES, async (item) => {
    if (!isSyncableLocalId(item.tableName, item.localId)) {
      await db.syncOutbox.delete(item.key);
      return;
    }

    let opError: string | null = null;
    let effectiveOp = item.op;

    if (item.op === 'upsert') {
      const localRecord = await db.getSyncTable(item.tableName).get(item.localId);
      if (localRecord) {
        const res = await upsertSingleRecordToCloud(user.id, deviceId, item.tableName, localRecord);
        opError = res.error;
      } else {
        // L'élément a été supprimé localement entre-temps
        effectiveOp = 'delete';
        const res = await deleteSingleRecordFromCloud(
          user.id,
          deviceId,
          item.tableName,
          item.localId,
          item.updatedAt,
        );
        opError = res.error;
      }
    } else {
      const res = await deleteSingleRecordFromCloud(
        user.id,
        deviceId,
        item.tableName,
        item.localId,
        item.updatedAt,
      );
      opError = res.error;
    }

    if (opError) {
      failed += 1;
      if (!firstError) firstError = opError;
      await db.syncOutbox.update(item.key, {
        attempts: (item.attempts ?? 0) + 1,
        lastError: opError,
      });
      return;
    }

    if (effectiveOp === 'upsert') {
      upserted += 1;
    } else {
      deleted += 1;
    }

    // Ne supprimer l'entrée que si aucune écriture locale plus récente ne l'a remplacée pendant l'appel HTTP
    const latestInOutbox = await db.syncOutbox.get(item.key);
    if (latestInOutbox && latestInOutbox.updatedAt === item.updatedAt && latestInOutbox.op === item.op) {
      await db.syncOutbox.delete(item.key);
    }
  });

  await bindLocalDataOwner(user.id);
  const remaining = await db.syncOutbox.count();
  writePersistedDirtyFlag(user.id, remaining > 0);

  const nowIso = new Date().toISOString();
  const localCounts = await computeLocalCounts();
  const meta: CloudSyncMeta = {
    syncedAt: nowIso,
    deviceId,
    counts: localCounts,
  };
  writeCachedSyncMetaEntry(user.id, {
    ...meta,
    cachedAt: Date.now(),
  });

  return {
    processed: upserted + deleted,
    upserted,
    deleted,
    failed,
    remaining,
    meta,
    error: firstError,
  };
}

// ============================================================================
// Migration transparente depuis l'ancien `user_sync_snapshots`
// ============================================================================

async function fetchLegacySnapshot(
  userId: string,
): Promise<{ snapshot: ZenbaseDocument<LegacySnapshotDoc> | null; error: string | null }> {
  const zb = requireZenbase();
  const { data, error } = await withTransientRetry(() =>
    zb
      .collection<LegacySnapshotDoc>(LEGACY_SYNC_SNAPSHOTS_COLLECTION)
      .where('user_id', '==', userId)
      .orderBy('updated_at', 'desc')
      .first(),
  );

  if (error) {
    if (isNotFoundError(error)) {
      return { snapshot: null, error: null };
    }
    return { snapshot: null, error };
  }
  return { snapshot: data, error: null };
}

function normalizeLegacyPayload(raw: Partial<P2PSyncPayload['data']> | undefined): P2PSyncPayload['data'] {
  return {
    accounts: Array.isArray(raw?.accounts) ? raw.accounts : [],
    transactions: Array.isArray(raw?.transactions) ? raw.transactions : [],
    shoppingLists: Array.isArray(raw?.shoppingLists) ? raw.shoppingLists : [],
    shoppingItems: Array.isArray(raw?.shoppingItems) ? raw.shoppingItems : [],
    debts: Array.isArray(raw?.debts) ? raw.debts : [],
    settings: (Array.isArray(raw?.settings) ? raw.settings : []).filter(
      (s) => !SYSTEM_SETTING_IDS.has(String((s as { id?: string })?.id ?? '')),
    ),
    categories: Array.isArray(raw?.categories) ? raw.categories : [],
    productPrices: Array.isArray(raw?.productPrices) ? raw.productPrices : [],
    wishlistCategories: Array.isArray(raw?.wishlistCategories) ? raw.wishlistCategories : [],
    wishlistItems: Array.isArray(raw?.wishlistItems) ? raw.wishlistItems : [],
  };
}

async function replaceLocalDbFromRecordsMap(
  userId: string,
  recordsByTable: Record<SyncTableName, Array<Record<string, unknown> & { id: string }>>,
): Promise<void> {
  const accounts = (recordsByTable.accounts ?? []) as unknown as Account[];
  const transactions = (recordsByTable.transactions ?? []) as unknown as Transaction[];
  const shoppingLists = (recordsByTable.shoppingLists ?? []) as unknown as ShoppingList[];
  const shoppingItems = (recordsByTable.shoppingItems ?? []) as unknown as ShoppingItem[];
  const debts = (recordsByTable.debts ?? []) as unknown as Debt[];
  const rawSettings = (recordsByTable.settings ?? []) as unknown as AppSettings[];
  const rawCategories = (recordsByTable.categories ?? []) as unknown as Category[];
  const productPrices = (recordsByTable.productPrices ?? []) as unknown as ProductPrice[];
  const wishlistCategories = (recordsByTable.wishlistCategories ?? []) as unknown as WishlistCategory[];
  const wishlistItems = (recordsByTable.wishlistItems ?? []) as unknown as WishlistItem[];

  const importedCategories = [...rawCategories];
  const defaultCategories = createDefaultCategories();
  (['expense', 'income', 'shopping'] as const).forEach((type) => {
    if (!importedCategories.some((cat) => cat.type === type)) {
      importedCategories.push(...defaultCategories.filter((cat) => cat.type === type));
    }
  });

  const importedSettings = rawSettings.filter((setting) => !SYSTEM_SETTING_IDS.has(setting.id));
  const defaultConfig = importedSettings.find((setting) => setting.id === 'default_config');
  if (!defaultConfig) {
    importedSettings.push({
      id: 'default_config',
      defaultCurrency: 'FRw',
      userName: 'Utilisateur OffAccount',
    });
  }
  importedSettings.push(
    {
      id: 'app_initialized',
      defaultCurrency: defaultConfig?.defaultCurrency || 'FRw',
    },
    {
      id: CLOUD_OWNER_SETTING_ID,
      defaultCurrency: defaultConfig?.defaultCurrency || 'FRw',
      ownerUserId: userId,
    },
  );

  await runWithoutDirtyTracking(async () => {
    await db.transaction(
      'rw',
      [
        db.accounts,
        db.transactions,
        db.shoppingLists,
        db.shoppingItems,
        db.debts,
        db.settings,
        db.categories,
        db.productPrices,
        db.wishlistCategories,
        db.wishlistItems,
        db.syncOutbox,
      ],
      async () => {
        await Promise.all([
          db.accounts.clear(),
          db.transactions.clear(),
          db.shoppingLists.clear(),
          db.shoppingItems.clear(),
          db.debts.clear(),
          db.settings.clear(),
          db.categories.clear(),
          db.productPrices.clear(),
          db.wishlistCategories.clear(),
          db.wishlistItems.clear(),
          db.syncOutbox.clear(),
        ]);

        if (accounts.length > 0) await db.accounts.bulkPut(accounts);
        if (transactions.length > 0) await db.transactions.bulkPut(transactions);
        if (shoppingLists.length > 0) await db.shoppingLists.bulkPut(shoppingLists);
        if (shoppingItems.length > 0) await db.shoppingItems.bulkPut(shoppingItems);
        if (debts.length > 0) await db.debts.bulkPut(debts);
        if (importedSettings.length > 0) await db.settings.bulkPut(importedSettings);
        if (importedCategories.length > 0) await db.categories.bulkPut(importedCategories);
        if (productPrices.length > 0) await db.productPrices.bulkPut(productPrices);
        if (wishlistCategories.length > 0) await db.wishlistCategories.bulkPut(wishlistCategories);
        if (wishlistItems.length > 0) await db.wishlistItems.bulkPut(wishlistItems);
      },
    );
  });

  await bindLocalDataOwner(userId);
}

async function enqueueAllLocalRecordsForInitialUpload(): Promise<number> {
  const outboxItems: SyncOutboxItem[] = [];
  const nowIso = new Date().toISOString();

  for (const { tableName } of SYNC_TABLES) {
    const rows = filterSyncableRows(tableName, await db.getSyncTable(tableName).toArray());
    for (const row of rows) {
      if (!row?.id) continue;
      outboxItems.push({
        key: makeOutboxKey(tableName, row.id),
        tableName,
        localId: row.id,
        op: 'upsert',
        updatedAt: getRecordUpdatedAt(row) || nowIso,
        attempts: 0,
      });
    }
  }

  if (outboxItems.length > 0) {
    await db.syncOutbox.bulkPut(outboxItems);
  }
  return outboxItems.length;
}

// ============================================================================
// Delta Pull & Synchronisation bidirectionnelle
// ============================================================================

async function pullDeltaFromCloudInternal(
  user: ZenbaseUser,
  options: { fullPull?: boolean } = {},
): Promise<{
  mergeResult: MergeResult;
  hadRemote: boolean;
  restoredCleanly: boolean;
  reconciliationQueued: number;
  error: string | null;
}> {
  const lastPulledAt = options.fullPull
    ? null
    : await readSyncMetaValue<string>(lastPulledMetaId(user.id));

  const sinceIso = lastPulledAt
    ? new Date(Math.max(0, parseTimestampMs(lastPulledAt) - DELTA_CLOCK_SKEW_MARGIN_MS)).toISOString()
    : null;

  const isFirstPull = !sinceIso;
  const localHasData = await hasLocalBusinessData();
  const pendingOutboxCount = await db.syncOutbox.count();

  // 1. Télécharger les changements des 10 collections + `oa_sync_deletions` avec concurrence bornée
  //    (évite de saturer l'instance Zenbase / SQLite avec 11 requêtes simultanées -> HTTP 500 "Server Error")
  type PullTarget =
    | { kind: 'table'; tableName: SyncTableName; collectionName: string }
    | { kind: 'deletions'; collectionName: typeof SYNC_DELETIONS_COLLECTION };

  const pullTargets: PullTarget[] = [
    ...SYNC_TABLES.map(({ tableName, collectionName }) => ({
      kind: 'table' as const,
      tableName,
      collectionName,
    })),
    { kind: 'deletions', collectionName: SYNC_DELETIONS_COLLECTION },
  ];

  const pullResults = await runWithConcurrency(pullTargets, MAX_CONCURRENT_READS, async (target) => {
    if (target.kind === 'deletions') {
      const res = await fetchAllRecordsForUser<CloudDeletionDoc>(
        target.collectionName,
        user.id,
        sinceIso ? { field: 'deleted_at', sinceIso } : undefined,
      );
      return { kind: 'deletions' as const, records: res.records, error: res.error };
    }

    const res = await fetchAllRecordsForUser<CloudEntityDoc>(
      target.collectionName,
      user.id,
      sinceIso ? { field: 'synced_at', sinceIso } : undefined,
    );
    return {
      kind: 'table' as const,
      tableName: target.tableName,
      records: res.records,
      error: res.error,
    };
  });

  const tableFetches: Array<{
    tableName: SyncTableName;
    records: ZenbaseDocument<CloudEntityDoc>[];
    error: string | null;
  }> = [];
  let deletionsFetch: { records: ZenbaseDocument<CloudDeletionDoc>[]; error: string | null } = {
    records: [],
    error: null,
  };

  for (const res of pullResults) {
    if (res.kind === 'deletions') {
      deletionsFetch = { records: res.records, error: res.error };
    } else {
      tableFetches.push({
        tableName: res.tableName,
        records: res.records,
        error: res.error,
      });
    }
  }

  const firstTableError = tableFetches.find((f) => f.error)?.error ?? deletionsFetch.error;
  if (firstTableError) {
    return {
      mergeResult: createEmptyMergeResult(),
      hadRemote: false,
      restoredCleanly: false,
      reconciliationQueued: 0,
      error: firstTableError,
    };
  }

  const totalRemoteEntities = tableFetches.reduce((sum, f) => sum + f.records.length, 0);
  const hadRemote = totalRemoteEntities > 0 || deletionsFetch.records.length > 0;

  // 2. Cas base locale vierge à la 1ère synchro : restauration directe propre sans pousser les valeurs par défaut
  if (isFirstPull && !localHasData && pendingOutboxCount === 0 && totalRemoteEntities > 0) {
    const recordsByTable = {} as Record<SyncTableName, Array<Record<string, unknown> & { id: string }>>;
    const mergeResult = createEmptyMergeResult();

    for (const fetch of tableFetches) {
      const validRecords: Array<Record<string, unknown> & { id: string }> = [];
      for (const doc of fetch.records) {
        const rec = doc.record;
        if (!rec || typeof rec.id !== 'string' || !isSyncableLocalId(fetch.tableName, rec.id)) {
          continue;
        }
        validRecords.push({
          ...rec,
          updatedAt: rec.updatedAt || doc.client_updated_at || doc.updated_at,
        });
        recordMergeStat(mergeResult, fetch.tableName, 'added');
      }
      recordsByTable[fetch.tableName] = validRecords;
    }

    await replaceLocalDbFromRecordsMap(user.id, recordsByTable);
    await writeSyncMetaValue(lastPulledMetaId(user.id), new Date().toISOString());

    return {
      mergeResult,
      hadRemote: true,
      restoredCleanly: true,
      reconciliationQueued: 0,
      error: null,
    };
  }

  // 3. Fusion granulaire LWW (Upserts + Deletions) dans Dexie
  const outboxEntries = await db.syncOutbox.toArray();
  const outboxMap = new Map<string, SyncOutboxItem>(outboxEntries.map((item) => [item.key, item]));

  const remoteSeenKeys = new Set<string>();
  const remoteDeletedKeys = new Map<string, string>(); // key -> max deleted_at
  for (const delDoc of deletionsFetch.records) {
    if (!isSyncTableName(delDoc.table_name) || typeof delDoc.local_id !== 'string') continue;
    const key = makeOutboxKey(delDoc.table_name, delDoc.local_id);
    const prev = remoteDeletedKeys.get(key);
    if (!prev || parseTimestampMs(delDoc.deleted_at) > parseTimestampMs(prev)) {
      remoteDeletedKeys.set(key, delDoc.deleted_at);
    }
  }

  const mergeResult = createEmptyMergeResult();
  const outboxKeysToClear: string[] = [];
  const missingLocalToEnqueue: SyncOutboxItem[] = [];

  await runWithoutDirtyTracking(async () => {
    for (const fetch of tableFetches) {
      const table = db.getSyncTable(fetch.tableName);
      const localRows = filterSyncableRows(fetch.tableName, await table.toArray());
      const localMap = new Map<string, Record<string, unknown> & { id: string; updatedAt?: string; createdAt?: string }>(
        localRows.map((row) => [row.id, row]),
      );

      const toPut: Array<Record<string, unknown> & { id: string }> = [];

      for (const doc of fetch.records) {
        const rec = doc.record;
        if (!rec || typeof rec.id !== 'string' || !isSyncableLocalId(fetch.tableName, rec.id)) {
          continue;
        }
        const key = makeOutboxKey(fetch.tableName, rec.id);
        remoteSeenKeys.add(key);

        const remoteUpdatedAt = doc.client_updated_at || getRecordUpdatedAt(rec) || doc.updated_at;
        const localRecord = localMap.get(rec.id) ?? null;
        const pendingOutbox = outboxMap.get(key) ?? null;

        const decision = resolveIncomingUpsert({
          remoteUpdatedAt,
          localRecord,
          pendingOutbox,
        });

        if (decision === 'apply') {
          const normalized = {
            ...rec,
            updatedAt: remoteUpdatedAt,
          };
          // Éviter une écriture inutile si l'objet est déjà strictement identique
          if (!localRecord || JSON.stringify(localRecord) !== JSON.stringify(normalized)) {
            toPut.push(normalized);
            recordMergeStat(mergeResult, fetch.tableName, localRecord ? 'updated' : 'added');
          }
          if (pendingOutbox) {
            outboxKeysToClear.push(key);
          }
        } else if (isFirstPull && localRecord && !pendingOutbox) {
          // Local plus récent lors d'une 1ère synchro : planifier son envoi vers le cloud
          missingLocalToEnqueue.push({
            key,
            tableName: fetch.tableName,
            localId: rec.id,
            op: 'upsert',
            updatedAt: getRecordUpdatedAt(localRecord),
            attempts: 0,
          });
        }
      }

      if (toPut.length > 0) {
        await table.bulkPut(toPut);
      }

      // Lors de la 1ère synchro sur un appareil contenant déjà des données locales (ex. upgrade v4->v5 ou mode hors-ligne avant connexion),
      // mettre en outbox les éléments locaux absents du serveur qui n'ont pas été supprimés sur le serveur.
      if (isFirstPull) {
        for (const localRow of localRows) {
          const key = makeOutboxKey(fetch.tableName, localRow.id);
          if (remoteSeenKeys.has(key) || outboxMap.has(key)) continue;

          const deletedAt = remoteDeletedKeys.get(key);
          if (deletedAt) {
            const delDecision = resolveIncomingDeletion({
              remoteDeletedAt: deletedAt,
              localRecord: localRow,
              pendingOutbox: null,
            });
            if (delDecision === 'delete') {
              continue; // Sera supprimé juste en dessous
            }
          }

          missingLocalToEnqueue.push({
            key,
            tableName: fetch.tableName,
            localId: localRow.id,
            op: 'upsert',
            updatedAt: getRecordUpdatedAt(localRow),
            attempts: 0,
          });
        }
      }
    }

    // 4. Appliquer les suppressions distantes (`oa_sync_deletions`)
    for (const [key, deletedAt] of remoteDeletedKeys.entries()) {
      const separatorIdx = key.indexOf(':');
      const tableName = key.slice(0, separatorIdx);
      const localId = key.slice(separatorIdx + 1);
      if (!isSyncTableName(tableName) || !isSyncableLocalId(tableName, localId)) continue;

      const table = db.getSyncTable(tableName);
      const localRecord = await table.get(localId);
      const pendingOutbox = outboxMap.get(key) ?? null;

      const decision = resolveIncomingDeletion({
        remoteDeletedAt: deletedAt,
        localRecord,
        pendingOutbox,
      });

      if (decision === 'delete') {
        if (localRecord) {
          await table.delete(localId);
          recordMergeStat(mergeResult, tableName, 'deleted');
        }
        if (pendingOutbox) {
          outboxKeysToClear.push(key);
        }
      }
    }
  });

  if (outboxKeysToClear.length > 0) {
    await db.syncOutbox.bulkDelete(outboxKeysToClear);
  }
  if (missingLocalToEnqueue.length > 0) {
    await db.syncOutbox.bulkPut(missingLocalToEnqueue);
  }

  await writeSyncMetaValue(lastPulledMetaId(user.id), new Date().toISOString());

  return {
    mergeResult,
    hadRemote,
    restoredCleanly: false,
    reconciliationQueued: missingLocalToEnqueue.length,
    error: null,
  };
}

export interface BidirectionalSyncResult {
  meta: CloudSyncMeta | null;
  mergeResult: MergeResult | null;
  hadRemote: boolean;
  restoredCleanly: boolean;
  skippedUpload: boolean;
  migratedFromLegacy: boolean;
  pushedCount: number;
  error: string | null;
}

export async function syncBidirectionalWithCloud(
  user: ZenbaseUser,
  deviceId: string,
  options: { force?: boolean } = {},
): Promise<BidirectionalSyncResult> {
  const ownershipError = await assertLocalOwnershipForPush(user);
  if (ownershipError) {
    return {
      meta: null,
      mergeResult: null,
      hadRemote: false,
      restoredCleanly: false,
      skippedUpload: false,
      migratedFromLegacy: false,
      pushedCount: 0,
      error: ownershipError,
    };
  }

  await db.waitForPendingOutboxWrites();

  // 1. Migration transparente unique depuis `user_sync_snapshots` vers les nouvelles collections `oa_*`
  const alreadyMigrated = Boolean(await readSyncMetaValue<boolean>(legacyMigratedMetaId(user.id)));
  let migratedFromLegacy = false;

  if (!alreadyMigrated) {
    const countsCheck = await fetchCloudTableCounts(user.id, { force: true, deviceId });
    if (countsCheck.error) {
      return {
        meta: null,
        mergeResult: null,
        hadRemote: false,
        restoredCleanly: false,
        skippedUpload: false,
        migratedFromLegacy: false,
        pushedCount: 0,
        error: countsCheck.error,
      };
    }

    if (countsCheck.totalCount === 0) {
      const legacy = await fetchLegacySnapshot(user.id);
      if (legacy.error) {
        return {
          meta: null,
          mergeResult: null,
          hadRemote: false,
          restoredCleanly: false,
          skippedUpload: false,
          migratedFromLegacy: false,
          pushedCount: 0,
          error: legacy.error,
        };
      }

      if (legacy.snapshot?.payload) {
        const normalized = normalizeLegacyPayload(legacy.snapshot.payload);
        const localHasData = await hasLocalBusinessData();

        if (!localHasData) {
          await replaceLocalDbFromRecordsMap(user.id, {
            accounts: normalized.accounts,
            transactions: normalized.transactions,
            shoppingLists: normalized.shoppingLists,
            shoppingItems: normalized.shoppingItems,
            debts: normalized.debts,
            settings: normalized.settings,
            categories: normalized.categories,
            productPrices: normalized.productPrices ?? [],
            wishlistCategories: normalized.wishlistCategories ?? [],
            wishlistItems: normalized.wishlistItems ?? [],
          });
        } else {
          const legacyPayload: P2PSyncPayload = {
            version: legacy.snapshot.version || 1,
            appName: 'OffAccount',
            syncedAt: legacy.snapshot.synced_at || legacy.snapshot.updated_at,
            deviceId: legacy.snapshot.device_id || 'legacy',
            data: normalized,
          };
          await runWithoutDirtyTracking(() => mergeDatabases(legacyPayload));
        }
        migratedFromLegacy = true;
      }

      const localHasDataAfterLegacy = await hasLocalBusinessData();
      if (migratedFromLegacy || localHasDataAfterLegacy) {
        await enqueueAllLocalRecordsForInitialUpload();
        const flushRes = await flushOutboxToCloud(user, deviceId);
        if (flushRes.error) {
          return {
            meta: flushRes.meta,
            mergeResult: null,
            hadRemote: migratedFromLegacy,
            restoredCleanly: false,
            skippedUpload: false,
            migratedFromLegacy,
            pushedCount: flushRes.processed,
            error: flushRes.error,
          };
        }

        await writeSyncMetaValue(legacyMigratedMetaId(user.id), true);
        await writeSyncMetaValue(lastPulledMetaId(user.id), new Date().toISOString());

        return {
          meta: flushRes.meta,
          mergeResult: null,
          hadRemote: migratedFromLegacy,
          restoredCleanly: false,
          skippedUpload: flushRes.processed === 0,
          migratedFromLegacy,
          pushedCount: flushRes.processed,
          error: null,
        };
      }
    }

    await writeSyncMetaValue(legacyMigratedMetaId(user.id), true);
  }

  // 2. Delta Pull des 10 collections + `oa_sync_deletions`
  const pullRes = await pullDeltaFromCloudInternal(user, { fullPull: Boolean(options.force && !(await readSyncMetaValue<string>(lastPulledMetaId(user.id)))) });
  if (pullRes.error) {
    return {
      meta: null,
      mergeResult: pullRes.mergeResult,
      hadRemote: pullRes.hadRemote,
      restoredCleanly: false,
      skippedUpload: false,
      migratedFromLegacy,
      pushedCount: 0,
      error: pullRes.error,
    };
  }

  if (pullRes.restoredCleanly) {
    const localCounts = await computeLocalCounts();
    const meta: CloudSyncMeta = {
      syncedAt: new Date().toISOString(),
      deviceId,
      counts: localCounts,
    };
    writeCachedSyncMetaEntry(user.id, { ...meta, cachedAt: Date.now() });
    writePersistedDirtyFlag(user.id, false);
    return {
      meta,
      mergeResult: pullRes.mergeResult,
      hadRemote: true,
      restoredCleanly: true,
      skippedUpload: true,
      migratedFromLegacy,
      pushedCount: 0,
      error: null,
    };
  }

  // 3. Flush de l'outbox locale (uniquement les éléments créés / modifiés / supprimés)
  const flushRes = await flushOutboxToCloud(user, deviceId);
  if (flushRes.error) {
    return {
      meta: flushRes.meta,
      mergeResult: pullRes.mergeResult,
      hadRemote: pullRes.hadRemote,
      restoredCleanly: false,
      skippedUpload: false,
      migratedFromLegacy,
      pushedCount: flushRes.processed,
      error: flushRes.error,
    };
  }

  await bindLocalDataOwner(user.id);
  const localCounts = await computeLocalCounts();
  const nowIso = new Date().toISOString();
  const meta: CloudSyncMeta = {
    syncedAt: nowIso,
    deviceId,
    counts: localCounts,
  };
  writeCachedSyncMetaEntry(user.id, { ...meta, cachedAt: Date.now() });

  return {
    meta,
    mergeResult: pullRes.mergeResult,
    hadRemote: pullRes.hadRemote,
    restoredCleanly: false,
    skippedUpload: flushRes.processed === 0,
    migratedFromLegacy,
    pushedCount: flushRes.processed,
    error: null,
  };
}

/**
 * Envoi vers le cloud :
 * - `force = false` (auto-sync) : vide uniquement `db.syncOutbox` (granulaire, 1 appel par élément modifié).
 * - `force = true` (action manuelle "Envoyer vers le cloud" ou post-import JSON) :
 *   aligne strictement chaque collection serveur sur l'état local (upsert des présents + delete des absents).
 */
export async function pushLocalToCloud(
  user: ZenbaseUser,
  deviceId: string,
  options: { force?: boolean } = {},
): Promise<{
  meta: CloudSyncMeta | null;
  skipped?: boolean;
  pushedCount?: number;
  deletedCount?: number;
  error: string | null;
}> {
  if (!options.force) {
    const flushRes = await flushOutboxToCloud(user, deviceId);
    return {
      meta: flushRes.meta,
      skipped: flushRes.processed === 0,
      pushedCount: flushRes.upserted,
      deletedCount: flushRes.deleted,
      error: flushRes.error,
    };
  }

  const ownershipError = await assertLocalOwnershipForPush(user);
  if (ownershipError) {
    return { meta: null, error: ownershipError };
  }

  await db.waitForPendingOutboxWrites();

  let pushedCount = 0;
  let deletedCount = 0;
  const nowIso = new Date().toISOString();

  for (const { tableName, collectionName } of SYNC_TABLES) {
    const [localRaw, remoteRes] = await Promise.all([
      db.getSyncTable(tableName).toArray(),
      fetchAllRecordsForUser<CloudEntityDoc>(collectionName, user.id),
    ]);

    if (remoteRes.error) {
      return { meta: null, error: remoteRes.error };
    }

    const localRows = filterSyncableRows(tableName, localRaw);
    const localIds = new Set(localRows.map((row) => row.id));

    // Upsert de tous les enregistrements locaux
    const upsertErrors = await runWithConcurrency(localRows, MAX_CONCURRENT_WRITES, async (row) => {
      const res = await upsertSingleRecordToCloud(user.id, deviceId, tableName, row);
      if (!res.error) pushedCount += 1;
      return res.error;
    });
    const firstUpsertErr = upsertErrors.find(Boolean);
    if (firstUpsertErr) {
      return { meta: null, error: firstUpsertErr };
    }

    // Hard-delete des enregistrements distants absents localement
    const remoteOrphans = remoteRes.records.filter((doc) => !localIds.has(doc.local_id));
    const deleteErrors = await runWithConcurrency(remoteOrphans, MAX_CONCURRENT_WRITES, async (doc) => {
      const localId = doc.local_id;
      if (localId) {
        const res = await deleteSingleRecordFromCloud(user.id, deviceId, tableName, localId, nowIso);
        if (!res.error) deletedCount += 1;
        return res.error;
      }
      const zb = requireZenbase();
      const res = await withTransientRetry(() => zb.collection(collectionName).delete(doc.id));
      if (!res.error || isNotFoundError(res.error)) {
        deletedCount += 1;
        return null;
      }
      return res.error;
    });
    const firstDeleteErr = deleteErrors.find(Boolean);
    if (firstDeleteErr) {
      return { meta: null, error: firstDeleteErr };
    }
  }

  await db.syncOutbox.clear();
  await bindLocalDataOwner(user.id);
  await writeSyncMetaValue(legacyMigratedMetaId(user.id), true);
  await writeSyncMetaValue(lastPulledMetaId(user.id), nowIso);
  writePersistedDirtyFlag(user.id, false);

  const localCounts = await computeLocalCounts();
  const meta: CloudSyncMeta = {
    syncedAt: nowIso,
    deviceId,
    counts: localCounts,
  };
  writeCachedSyncMetaEntry(user.id, { ...meta, cachedAt: Date.now() });

  return {
    meta,
    skipped: false,
    pushedCount,
    deletedCount,
    error: null,
  };
}

/**
 * Remplace intégralement la base locale par les 10 collections serveur de l'utilisateur.
 */
export async function restoreLocalFromCloud(
  user: ZenbaseUser,
): Promise<{ meta: CloudSyncMeta | null; error: string | null }> {
  const fetches = await runWithConcurrency(
    SYNC_TABLES,
    MAX_CONCURRENT_READS,
    async ({ tableName, collectionName }) => {
      const res = await fetchAllRecordsForUser<CloudEntityDoc>(collectionName, user.id);
      return { tableName, records: res.records, error: res.error };
    },
  );

  const firstError = fetches.find((f) => f.error)?.error ?? null;
  if (firstError) {
    return { meta: null, error: firstError };
  }

  const totalRemote = fetches.reduce((sum, f) => sum + f.records.length, 0);
  if (totalRemote === 0) {
    return {
      meta: null,
      error: 'Aucune donnée synchronisée trouvée dans le cloud pour ce compte.',
    };
  }

  const recordsByTable = {} as Record<SyncTableName, Array<Record<string, unknown> & { id: string }>>;
  for (const f of fetches) {
    recordsByTable[f.tableName] = f.records
      .filter((doc) => doc.record && typeof doc.record.id === 'string' && isSyncableLocalId(f.tableName, doc.record.id))
      .map((doc) => ({
        ...doc.record,
        updatedAt: doc.record.updatedAt || doc.client_updated_at || doc.updated_at,
      }));
  }

  await replaceLocalDbFromRecordsMap(user.id, recordsByTable);
  const nowIso = new Date().toISOString();
  await writeSyncMetaValue(legacyMigratedMetaId(user.id), true);
  await writeSyncMetaValue(lastPulledMetaId(user.id), nowIso);
  writePersistedDirtyFlag(user.id, false);

  const localCounts = await computeLocalCounts();
  const meta: CloudSyncMeta = {
    syncedAt: nowIso,
    deviceId: getOrCreateDeviceId(),
    counts: localCounts,
  };
  writeCachedSyncMetaEntry(user.id, { ...meta, cachedAt: Date.now() });

  return { meta, error: null };
}

// ============================================================================
// Traitement des événements Zenbase Realtime (par élément)
// ============================================================================

export interface RealtimeApplyResult {
  applied: boolean;
  action?: 'added' | 'updated' | 'deleted';
  tableName?: SyncTableName;
  meta: CloudSyncMeta | null;
  error: string | null;
}

/**
 * Applique un événement Realtime (`record.created`, `record.updated`, `record.deleted`)
 * reçu sur l'une des 10 collections métier `oa_*`.
 */
export async function applyRealtimeEntityEvent(
  user: ZenbaseUser,
  deviceId: string,
  collectionName: string,
  event: ZenbaseRealtimeDbEvent<CloudEntityDoc>,
): Promise<RealtimeApplyResult> {
  const tableName = getTableNameForCollection(collectionName);
  if (!tableName) {
    return { applied: false, meta: null, error: null };
  }

  // Cas suppression directe sur la collection métier (filet de sécurité en complément de `oa_sync_deletions`)
  if (event.event === 'record.deleted') {
    const cloudId = event.record_id;
    if (!cloudId) {
      return { applied: false, meta: null, error: null };
    }

    const table = db.getSyncTable(tableName);
    const localRows = filterSyncableRows(tableName, await table.toArray());
    const matched = localRows.find((row) => makeCloudDocId(user.id, tableName, row.id) === cloudId);
    if (!matched) {
      return { applied: false, meta: null, error: null };
    }

    const key = makeOutboxKey(tableName, matched.id);
    const pendingOutbox = await db.syncOutbox.get(key);
    const decision = resolveIncomingDeletion({
      remoteDeletedAt: event.timestamp || new Date().toISOString(),
      localRecord: matched,
      pendingOutbox,
    });

    if (decision !== 'delete') {
      return { applied: false, meta: null, error: null };
    }

    await runWithoutDirtyTracking(async () => {
      await table.delete(matched.id);
    });
    if (pendingOutbox) {
      await db.syncOutbox.delete(key);
    }

    const localCounts = await computeLocalCounts();
    const nowIso = new Date().toISOString();
    const meta: CloudSyncMeta = { syncedAt: nowIso, deviceId: 'remote', counts: localCounts };
    writeCachedSyncMetaEntry(user.id, { ...meta, cachedAt: Date.now() });

    return { applied: true, action: 'deleted', tableName, meta, error: null };
  }

  if (event.event !== 'record.created' && event.event !== 'record.updated') {
    return { applied: false, meta: null, error: null };
  }

  const doc = event.record;
  if (!doc || doc.user_id !== user.id || doc.device_id === deviceId) {
    return { applied: false, meta: null, error: null };
  }

  const incomingRecord = doc.record;
  if (!incomingRecord || typeof incomingRecord.id !== 'string' || !isSyncableLocalId(tableName, incomingRecord.id)) {
    return { applied: false, meta: null, error: null };
  }

  const table = db.getSyncTable(tableName);
  const key = makeOutboxKey(tableName, incomingRecord.id);
  const [localRecord, pendingOutbox] = await Promise.all([
    table.get(incomingRecord.id),
    db.syncOutbox.get(key),
  ]);

  const remoteUpdatedAt = doc.client_updated_at || getRecordUpdatedAt(incomingRecord) || doc.updated_at;
  const decision = resolveIncomingUpsert({
    remoteUpdatedAt,
    localRecord,
    pendingOutbox,
  });

  if (decision !== 'apply') {
    return { applied: false, meta: null, error: null };
  }

  const normalized = {
    ...incomingRecord,
    updatedAt: remoteUpdatedAt,
  };

  if (localRecord && JSON.stringify(localRecord) === JSON.stringify(normalized)) {
    return { applied: false, meta: null, error: null };
  }

  await runWithoutDirtyTracking(async () => {
    await table.put(normalized);
  });

  if (pendingOutbox) {
    await db.syncOutbox.delete(key);
  }

  const nowIso = doc.synced_at || new Date().toISOString();
  await writeSyncMetaValue(lastPulledMetaId(user.id), nowIso);

  const localCounts = await computeLocalCounts();
  const meta: CloudSyncMeta = {
    syncedAt: nowIso,
    deviceId: doc.device_id || 'remote',
    counts: localCounts,
  };
  writeCachedSyncMetaEntry(user.id, { ...meta, cachedAt: Date.now() });

  return {
    applied: true,
    action: localRecord ? 'updated' : 'added',
    tableName,
    meta,
    error: null,
  };
}

/**
 * Applique un événement Realtime reçu sur `oa_sync_deletions`.
 */
export async function applyRealtimeDeletionEvent(
  user: ZenbaseUser,
  deviceId: string,
  event: ZenbaseRealtimeDbEvent<CloudDeletionDoc>,
): Promise<RealtimeApplyResult> {
  if (event.event !== 'record.created' && event.event !== 'record.updated') {
    return { applied: false, meta: null, error: null };
  }

  const doc = event.record;
  if (!doc || doc.user_id !== user.id || doc.device_id === deviceId) {
    return { applied: false, meta: null, error: null };
  }

  if (!isSyncTableName(doc.table_name) || !isSyncableLocalId(doc.table_name, doc.local_id)) {
    return { applied: false, meta: null, error: null };
  }

  const table = db.getSyncTable(doc.table_name);
  const key = makeOutboxKey(doc.table_name, doc.local_id);
  const [localRecord, pendingOutbox] = await Promise.all([
    table.get(doc.local_id),
    db.syncOutbox.get(key),
  ]);

  const decision = resolveIncomingDeletion({
    remoteDeletedAt: doc.deleted_at,
    localRecord,
    pendingOutbox,
  });

  if (decision !== 'delete') {
    return { applied: false, meta: null, error: null };
  }

  let didDelete = false;
  if (localRecord) {
    await runWithoutDirtyTracking(async () => {
      await table.delete(doc.local_id);
    });
    didDelete = true;
  }

  if (pendingOutbox) {
    await db.syncOutbox.delete(key);
  }

  if (!didDelete) {
    return { applied: false, meta: null, error: null };
  }

  const nowIso = doc.deleted_at || new Date().toISOString();
  await writeSyncMetaValue(lastPulledMetaId(user.id), nowIso);

  const localCounts = await computeLocalCounts();
  const meta: CloudSyncMeta = {
    syncedAt: nowIso,
    deviceId: doc.device_id || 'remote',
    counts: localCounts,
  };
  writeCachedSyncMetaEntry(user.id, { ...meta, cachedAt: Date.now() });

  return {
    applied: true,
    action: 'deleted',
    tableName: doc.table_name,
    meta,
    error: null,
  };
}

// ============================================================================
// Profil utilisateur & suppression définitive de compte
// ============================================================================

function readCachedProfile(userId: string): CachedProfileEntry | null {
  const fromMemory = memoryProfileCache.get(userId);
  if (fromMemory) return fromMemory;
  try {
    const raw = sessionStorage.getItem(`${PROFILE_CACHE_KEY_PREFIX}${userId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedProfileEntry;
    if (parsed && typeof parsed.fetchedAt === 'number') {
      memoryProfileCache.set(userId, parsed);
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function writeCachedProfile(userId: string, profile: ZenbaseDocument<UserProfileDoc> | null): void {
  const entry: CachedProfileEntry = { profile, fetchedAt: Date.now() };
  memoryProfileCache.set(userId, entry);
  try {
    sessionStorage.setItem(`${PROFILE_CACHE_KEY_PREFIX}${userId}`, JSON.stringify(entry));
  } catch {
    // Ignore sessionStorage errors
  }
}

export async function fetchCloudProfile(
  userId: string,
  options: { force?: boolean; maxAgeMs?: number } = {},
): Promise<{ profile: ZenbaseDocument<UserProfileDoc> | null; error: string | null }> {
  const maxAgeMs = options.maxAgeMs ?? PROFILE_CACHE_TTL_MS;
  if (!options.force) {
    const cached = readCachedProfile(userId);
    if (cached && Date.now() - cached.fetchedAt < maxAgeMs) {
      return { profile: cached.profile, error: null };
    }
  }

  const existingFlight = inFlightProfileFetches.get(userId);
  if (existingFlight) {
    return existingFlight;
  }

  const promise = (async () => {
    const zb = requireZenbase();
    const { data, error } = await withTransientRetry(() =>
      zb
        .collection<UserProfileDoc>(PROFILES_COLLECTION)
        .where('user_id', '==', userId)
        .first(),
    );

    if (error) return { profile: null, error };
    writeCachedProfile(userId, data);
    return { profile: data, error: null };
  })().finally(() => {
    inFlightProfileFetches.delete(userId);
  });

  inFlightProfileFetches.set(userId, promise);
  return promise;
}

export async function upsertCloudProfile(
  user: ZenbaseUser,
  updates: { display_name?: string; default_currency?: string },
): Promise<{ profile: ZenbaseDocument<UserProfileDoc> | null; error: string | null }> {
  const zb = requireZenbase();

  const cached = readCachedProfile(user.id);
  let existingProfile = cached?.profile ?? null;
  if (!cached) {
    const fetched = await fetchCloudProfile(user.id, { force: true });
    if (fetched.error) {
      return { profile: null, error: fetched.error };
    }
    existingProfile = fetched.profile;
  }

  const payload: UserProfileDoc = {
    user_id: user.id,
    email: user.email,
    display_name: updates.display_name ?? existingProfile?.display_name ?? '',
    default_currency: updates.default_currency ?? existingProfile?.default_currency ?? 'FRw',
    updated_at: new Date().toISOString(),
  };

  if (existingProfile?.id) {
    const { data, error } = await withTransientRetry(() =>
      zb
        .collection<UserProfileDoc>(PROFILES_COLLECTION)
        .upsert(existingProfile.id, payload, false),
    );
    if (!error && data) {
      writeCachedProfile(user.id, data);
    }
    return { profile: data, error };
  }

  const created = await zb.collection<UserProfileDoc>(PROFILES_COLLECTION).create(payload);
  if (!created.error && created.data) {
    writeCachedProfile(user.id, created.data);
  }
  return { profile: created.data, error: created.error };
}

function readCachedDeletedCheck(userId: string): CachedDeletedCheckEntry | null {
  const fromMemory = memoryDeletedCache.get(userId);
  if (fromMemory) return fromMemory;
  try {
    const raw = sessionStorage.getItem(`${DELETED_CHECK_KEY_PREFIX}${userId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedDeletedCheckEntry;
    if (parsed && typeof parsed.checkedAt === 'number' && typeof parsed.deleted === 'boolean') {
      memoryDeletedCache.set(userId, parsed);
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function writeCachedDeletedCheck(userId: string, deleted: boolean): void {
  const entry: CachedDeletedCheckEntry = { deleted, checkedAt: Date.now() };
  memoryDeletedCache.set(userId, entry);
  try {
    sessionStorage.setItem(`${DELETED_CHECK_KEY_PREFIX}${userId}`, JSON.stringify(entry));
  } catch {
    // Ignore sessionStorage errors
  }
}

export async function isAccountMarkedDeleted(
  userId: string,
  options: { force?: boolean; maxAgeMs?: number } = {},
): Promise<boolean> {
  const maxAgeMs = options.maxAgeMs ?? DELETED_CHECK_TTL_MS;
  if (!options.force) {
    const cached = readCachedDeletedCheck(userId);
    if (cached && !cached.deleted && Date.now() - cached.checkedAt < maxAgeMs) {
      return false;
    }
  }

  const existingFlight = inFlightDeletedChecks.get(userId);
  if (existingFlight) {
    return existingFlight;
  }

  const promise = (async () => {
    const zb = requireZenbase();
    const { data, error } = await withTransientRetry(() =>
      zb
        .collection<DeletedAccountDoc>(DELETED_ACCOUNTS_COLLECTION)
        .where('user_id', '==', userId)
        .first(),
    );

    if (error) return false;
    const deleted = Boolean(data);
    writeCachedDeletedCheck(userId, deleted);
    return deleted;
  })().finally(() => {
    inFlightDeletedChecks.delete(userId);
  });

  inFlightDeletedChecks.set(userId, promise);
  return promise;
}

/**
 * Supprime définitivement toutes les données cloud de l'utilisateur
 * (10 collections `oa_*`, `oa_sync_deletions`, anciens `user_sync_snapshots`, `user_profiles`),
 * tente la suppression directe du compte via l'API Zenbase, et enregistre un marqueur si nécessaire.
 */
export async function deleteUserCloudAccountAndData(
  user: ZenbaseUser,
): Promise<{ error: string | null; hardDeleted: boolean }> {
  const zb = requireZenbase();

  const collectionsToPurge = [
    ...SYNC_TABLES.map((t) => t.collectionName),
    SYNC_DELETIONS_COLLECTION,
    LEGACY_SYNC_SNAPSHOTS_COLLECTION,
    PROFILES_COLLECTION,
  ];

  for (const colName of collectionsToPurge) {
    const res = await fetchAllRecordsForUser<Record<string, unknown>>(colName, user.id);
    if (res.error) {
      if (isNotFoundError(res.error)) continue;
      return { error: `Impossible de lire ${colName} : ${res.error}`, hardDeleted: false };
    }

    const deleteErrors = await runWithConcurrency(res.records, MAX_CONCURRENT_WRITES, async (doc) => {
      const del = await withTransientRetry(() => zb.collection(colName).delete(doc.id));
      if (del.error && !isNotFoundError(del.error)) {
        return del.error;
      }
      return null;
    });

    const firstDelErr = deleteErrors.find(Boolean);
    if (firstDelErr) {
      return {
        error: `Impossible de supprimer vos données dans ${colName} : ${firstDelErr}`,
        hardDeleted: false,
      };
    }
  }

  let hardDeleted = false;
  const userToken = zb.auth.getToken();
  if (userToken && ZENBASE_CONFIG.apiKey) {
    try {
      const response = await fetch(`${zb.getEndpoint()}/auth/user`, {
        method: 'DELETE',
        headers: {
          Accept: 'application/json',
          'X-Zenbase-Api-Key': ZENBASE_CONFIG.apiKey,
          Authorization: `Bearer ${userToken}`,
          'X-Zenbase-User-Token': userToken,
        },
      });
      if (response.ok) {
        hardDeleted = true;
      }
    } catch {
      // Fall back to deletion marker + signOut
    }
  }

  if (!hardDeleted) {
    const existingMarker = await zb
      .collection<DeletedAccountDoc>(DELETED_ACCOUNTS_COLLECTION)
      .where('user_id', '==', user.id)
      .first();

    if (!existingMarker.data) {
      const created = await zb.collection<DeletedAccountDoc>(DELETED_ACCOUNTS_COLLECTION).create({
        user_id: user.id,
        email: user.email,
        deleted_at: new Date().toISOString(),
      });
      if (created.error) {
        return {
          error: `Impossible de finaliser la suppression du compte : ${created.error}`,
          hardDeleted: false,
        };
      }
    }
  }

  clearSyncServiceCaches(user.id);
  return { error: null, hardDeleted };
}
