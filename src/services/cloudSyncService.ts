import type { ZenbaseDocument, ZenbaseUser } from '@hacp0012/zenbase-sdk';
import { createDefaultCategories, db } from '../db/database';
import { requireZenbase, ZENBASE_CONFIG } from '../lib/zenbase';
import {
  exportLocalDatabaseForSync,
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

export const SYNC_COLLECTION = 'user_sync_snapshots';
export const PROFILES_COLLECTION = 'user_profiles';
export const DELETED_ACCOUNTS_COLLECTION = 'deleted_accounts';
const DEVICE_ID_STORAGE_KEY = 'offaccount_device_id';

const SNAPSHOT_MEMORY_TTL_MS = 30_000;
const META_CACHE_TTL_MS = 60_000;
const PROFILE_CACHE_TTL_MS = 15 * 60_000;
const DELETED_CHECK_TTL_MS = 10 * 60_000;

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

export interface CloudSyncSnapshotDoc {
  user_id: string;
  user_email: string;
  version: number;
  device_id: string;
  synced_at: string;
  payload_hash?: string;
  counts: CloudSyncCounts;
  payload: P2PSyncPayload['data'];
}

export interface CloudSnapshotMeta {
  docId: string;
  syncedAt: string;
  deviceId: string;
  counts: CloudSyncCounts;
  payloadHash?: string;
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

interface CachedSyncState {
  docId: string;
  syncedAt: string;
  deviceId: string;
  counts: CloudSyncCounts;
  payloadHash: string;
  cachedAt: number;
}

interface MemorySnapshotEntry {
  snapshot: ZenbaseDocument<CloudSyncSnapshotDoc> | null;
  fetchedAt: number;
}

interface CachedProfileEntry {
  profile: ZenbaseDocument<UserProfileDoc> | null;
  fetchedAt: number;
}

interface CachedDeletedCheckEntry {
  deleted: boolean;
  checkedAt: number;
}

// Caches mémoire & déduplication des requêtes concurrentes (in-flight coalescing)
const memorySnapshotCache = new Map<string, MemorySnapshotEntry>();
const memorySyncStateCache = new Map<string, CachedSyncState>();
const memoryProfileCache = new Map<string, CachedProfileEntry>();
const memoryDeletedCache = new Map<string, CachedDeletedCheckEntry>();

const inFlightSnapshotFetches = new Map<
  string,
  Promise<{ snapshot: ZenbaseDocument<CloudSyncSnapshotDoc> | null; error: string | null }>
>();
const inFlightProfileFetches = new Map<
  string,
  Promise<{ profile: ZenbaseDocument<UserProfileDoc> | null; error: string | null }>
>();
const inFlightDeletedChecks = new Map<string, Promise<boolean>>();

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
    memorySnapshotCache.delete(userId);
    memorySyncStateCache.delete(userId);
    memoryProfileCache.delete(userId);
    memoryDeletedCache.delete(userId);
    inFlightSnapshotFetches.delete(userId);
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

  memorySnapshotCache.clear();
  memorySyncStateCache.clear();
  memoryProfileCache.clear();
  memoryDeletedCache.clear();
  inFlightSnapshotFetches.clear();
  inFlightProfileFetches.clear();
  inFlightDeletedChecks.clear();
}

function readCachedSyncState(userId: string): CachedSyncState | null {
  const fromMemory = memorySyncStateCache.get(userId);
  if (fromMemory) return fromMemory;

  try {
    const raw = localStorage.getItem(`${SYNC_CACHE_KEY_PREFIX}${userId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedSyncState;
    if (parsed && typeof parsed.docId === 'string' && typeof parsed.payloadHash === 'string') {
      memorySyncStateCache.set(userId, parsed);
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function writeCachedSyncState(userId: string, state: CachedSyncState): void {
  memorySyncStateCache.set(userId, state);
  try {
    localStorage.setItem(`${SYNC_CACHE_KEY_PREFIX}${userId}`, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

export function readCachedCloudMeta(userId: string | undefined): CloudSnapshotMeta | null {
  if (!userId) return null;
  const cached = readCachedSyncState(userId);
  if (!cached) return null;
  return {
    docId: cached.docId,
    syncedAt: cached.syncedAt,
    deviceId: cached.deviceId,
    counts: cached.counts,
    payloadHash: cached.payloadHash,
  };
}

function sanitizeSettingsForSync(
  settings: (Record<string, unknown> & { id: string })[],
): (Record<string, unknown> & { id: string })[] {
  return settings.filter((item) => !SYSTEM_SETTING_IDS.has(item.id));
}

function normalizePayload(raw: Partial<P2PSyncPayload['data']> | undefined): P2PSyncPayload['data'] {
  return {
    accounts: Array.isArray(raw?.accounts) ? raw.accounts : [],
    transactions: Array.isArray(raw?.transactions) ? raw.transactions : [],
    shoppingLists: Array.isArray(raw?.shoppingLists) ? raw.shoppingLists : [],
    shoppingItems: Array.isArray(raw?.shoppingItems) ? raw.shoppingItems : [],
    debts: Array.isArray(raw?.debts) ? raw.debts : [],
    settings: sanitizeSettingsForSync(
      (Array.isArray(raw?.settings) ? raw.settings : []) as (Record<string, unknown> & { id: string })[],
    ) as P2PSyncPayload['data']['settings'],
    categories: Array.isArray(raw?.categories) ? raw.categories : [],
    productPrices: Array.isArray(raw?.productPrices) ? raw.productPrices : [],
    wishlistCategories: Array.isArray(raw?.wishlistCategories) ? raw.wishlistCategories : [],
    wishlistItems: Array.isArray(raw?.wishlistItems) ? raw.wishlistItems : [],
  };
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(obj[key])}`).join(',')}}`;
}

/**
 * Calcule une empreinte déterministe du payload de synchronisation.
 * Trie les enregistrements par `id` et normalise les clés afin que deux états identiques
 * produisent toujours exactement la même empreinte (évite tout upload inutile).
 */
export function computePayloadHash(rawData: Partial<P2PSyncPayload['data']> | undefined): string {
  const normalized = normalizePayload(rawData);
  const sortById = <T extends { id?: unknown }>(rows: T[] | undefined): T[] => {
    if (!Array.isArray(rows) || rows.length <= 1) return rows ?? [];
    return [...rows].sort((a, b) => String(a?.id ?? '').localeCompare(String(b?.id ?? '')));
  };

  const canonical = canonicalStringify({
    accounts: sortById(normalized.accounts),
    transactions: sortById(normalized.transactions),
    shoppingLists: sortById(normalized.shoppingLists),
    shoppingItems: sortById(normalized.shoppingItems),
    debts: sortById(normalized.debts),
    settings: sortById(normalized.settings),
    categories: sortById(normalized.categories),
    productPrices: sortById(normalized.productPrices),
    wishlistCategories: sortById(normalized.wishlistCategories),
    wishlistItems: sortById(normalized.wishlistItems),
  });

  // Dual 32-bit FNV-1a hash (64 bits + longueur) : synchrone, rapide et sans dépendance crypto
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < canonical.length; i += 1) {
    const ch = canonical.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }

  return `v1:${canonical.length}:${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0)
    .toString(16)
    .padStart(8, '0')}`;
}

function computeCounts(data: P2PSyncPayload['data']): CloudSyncCounts {
  return {
    accounts: Array.isArray(data.accounts) ? data.accounts.length : 0,
    transactions: Array.isArray(data.transactions) ? data.transactions.length : 0,
    shoppingLists: Array.isArray(data.shoppingLists) ? data.shoppingLists.length : 0,
    shoppingItems: Array.isArray(data.shoppingItems) ? data.shoppingItems.length : 0,
    debts: Array.isArray(data.debts) ? data.debts.length : 0,
    wishlistItems: Array.isArray(data.wishlistItems) ? data.wishlistItems.length : 0,
    categories: Array.isArray(data.categories) ? data.categories.length : 0,
    productPrices: Array.isArray(data.productPrices) ? data.productPrices.length : 0,
  };
}

function getSnapshotPayloadHash(doc: ZenbaseDocument<CloudSyncSnapshotDoc>): string {
  if (typeof doc.payload_hash === 'string' && doc.payload_hash.length > 0) {
    return doc.payload_hash;
  }
  return computePayloadHash(doc.payload);
}

function extractSnapshotMeta(doc: ZenbaseDocument<CloudSyncSnapshotDoc>): CloudSnapshotMeta {
  const payloadHash = getSnapshotPayloadHash(doc);
  return {
    docId: doc.id,
    syncedAt: doc.synced_at || doc.updated_at || doc.created_at,
    deviceId: doc.device_id || 'inconnu',
    counts: doc.counts ?? computeCounts(normalizePayload(doc.payload)),
    payloadHash,
  };
}

function recordSnapshotInCache(userId: string, doc: ZenbaseDocument<CloudSyncSnapshotDoc>): CloudSnapshotMeta {
  const now = Date.now();
  const meta = extractSnapshotMeta(doc);
  memorySnapshotCache.set(userId, { snapshot: doc, fetchedAt: now });
  writeCachedSyncState(userId, {
    docId: meta.docId,
    syncedAt: meta.syncedAt,
    deviceId: meta.deviceId,
    counts: meta.counts,
    payloadHash: meta.payloadHash ?? getSnapshotPayloadHash(doc),
    cachedAt: now,
  });
  return meta;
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

export async function fetchCloudSnapshot(
  userId: string,
  options: { force?: boolean; maxAgeMs?: number } = {},
): Promise<{ snapshot: ZenbaseDocument<CloudSyncSnapshotDoc> | null; error: string | null }> {
  const maxAgeMs = options.maxAgeMs ?? SNAPSHOT_MEMORY_TTL_MS;
  if (!options.force) {
    const cached = memorySnapshotCache.get(userId);
    if (cached && Date.now() - cached.fetchedAt < maxAgeMs) {
      return { snapshot: cached.snapshot, error: null };
    }
  }

  // Coalesce concurrent requests for the same user into a single HTTP request
  const existingFlight = inFlightSnapshotFetches.get(userId);
  if (existingFlight) {
    return existingFlight;
  }

  const promise = (async () => {
    const zb = requireZenbase();
    const { data, error } = await zb
      .collection<CloudSyncSnapshotDoc>(SYNC_COLLECTION)
      .where('user_id', '==', userId)
      .orderBy('updated_at', 'desc')
      .first();

    if (error) {
      return { snapshot: null, error };
    }

    if (data) {
      recordSnapshotInCache(userId, data);
    } else {
      memorySnapshotCache.set(userId, { snapshot: null, fetchedAt: Date.now() });
    }

    return { snapshot: data, error: null };
  })().finally(() => {
    inFlightSnapshotFetches.delete(userId);
  });

  inFlightSnapshotFetches.set(userId, promise);
  return promise;
}

export async function fetchCloudSnapshotMeta(
  userId: string,
  options: { force?: boolean; maxAgeMs?: number } = {},
): Promise<{ meta: CloudSnapshotMeta | null; error: string | null }> {
  const maxAgeMs = options.maxAgeMs ?? META_CACHE_TTL_MS;
  if (!options.force) {
    const cached = readCachedSyncState(userId);
    if (cached && Date.now() - cached.cachedAt < maxAgeMs) {
      return {
        meta: {
          docId: cached.docId,
          syncedAt: cached.syncedAt,
          deviceId: cached.deviceId,
          counts: cached.counts,
          payloadHash: cached.payloadHash,
        },
        error: null,
      };
    }
  }

  const { snapshot, error } = await fetchCloudSnapshot(userId, { force: options.force, maxAgeMs });
  if (error) return { meta: null, error };
  if (!snapshot) return { meta: null, error: null };
  return { meta: extractSnapshotMeta(snapshot), error: null };
}

async function buildSnapshotDocument(
  user: ZenbaseUser,
  deviceId: string,
): Promise<{ doc: CloudSyncSnapshotDoc; payloadHash: string }> {
  const localExport = await exportLocalDatabaseForSync(deviceId);
  const sanitizedPayload = normalizePayload(localExport.data);
  const payloadHash = computePayloadHash(sanitizedPayload);

  return {
    payloadHash,
    doc: {
      user_id: user.id,
      user_email: user.email,
      version: localExport.version,
      device_id: deviceId,
      synced_at: new Date().toISOString(),
      payload_hash: payloadHash,
      counts: computeCounts(sanitizedPayload),
      payload: sanitizedPayload,
    },
  };
}

async function saveSnapshotToCloud(
  userId: string,
  existingDocId: string | null,
  doc: CloudSyncSnapshotDoc,
): Promise<{ meta: CloudSnapshotMeta | null; error: string | null }> {
  const zb = requireZenbase();
  const collection = zb.collection<CloudSyncSnapshotDoc>(SYNC_COLLECTION);

  if (existingDocId) {
    // Utilise `.upsert(id, doc, true)` du SDK v1.5.0 : remplace ou recrée en 1 seul appel HTTP
    const { data, error } = await collection.upsert(existingDocId, doc, true);
    if (error || !data) {
      return { meta: null, error: error ?? 'Impossible de mettre à jour la sauvegarde cloud.' };
    }
    return { meta: recordSnapshotInCache(userId, data), error: null };
  }

  const created = await collection.create(doc);
  if (created.error || !created.data) {
    return {
      meta: null,
      error: created.error ?? 'Impossible de créer la sauvegarde cloud.',
    };
  }

  return { meta: recordSnapshotInCache(userId, created.data), error: null };
}

export async function pushLocalToCloud(
  user: ZenbaseUser,
  deviceId: string,
  options: { force?: boolean } = {},
): Promise<{ meta: CloudSnapshotMeta | null; skipped?: boolean; error: string | null }> {
  const ownershipError = await assertLocalOwnershipForPush(user);
  if (ownershipError) {
    return { meta: null, error: ownershipError };
  }

  const { doc, payloadHash } = await buildSnapshotDocument(user, deviceId);
  const cachedState = readCachedSyncState(user.id);

  // Aucune modification réelle par rapport au dernier état synchronisé : 0 appel serveur
  if (!options.force && cachedState && cachedState.payloadHash === payloadHash) {
    writePersistedDirtyFlag(user.id, false);
    return {
      meta: {
        docId: cachedState.docId,
        syncedAt: cachedState.syncedAt,
        deviceId: cachedState.deviceId,
        counts: cachedState.counts,
        payloadHash: cachedState.payloadHash,
      },
      skipped: true,
      error: null,
    };
  }

  // Si l'identifiant du document cloud est déjà en cache, on envoie directement via upsert (1 appel au lieu de 2)
  let targetDocId: string | null = cachedState?.docId ?? null;
  if (!targetDocId) {
    const existing = await fetchCloudSnapshot(user.id, { force: true });
    if (existing.error) {
      return { meta: null, error: existing.error };
    }
    targetDocId = existing.snapshot?.id ?? null;
  }

  const saved = await saveSnapshotToCloud(user.id, targetDocId, doc);
  if (!saved.error) {
    await bindLocalDataOwner(user.id);
    writePersistedDirtyFlag(user.id, false);
  }
  return { ...saved, skipped: false };
}

export async function syncBidirectionalWithCloud(
  user: ZenbaseUser,
  deviceId: string,
  options: {
    force?: boolean;
    remoteSnapshotOverride?: ZenbaseDocument<CloudSyncSnapshotDoc> | null;
  } = {},
): Promise<{
  meta: CloudSnapshotMeta | null;
  mergeResult: MergeResult | null;
  hadRemote: boolean;
  restoredCleanly: boolean;
  skippedUpload: boolean;
  error: string | null;
}> {
  const ownershipError = await assertLocalOwnershipForPush(user);
  if (ownershipError) {
    return {
      meta: null,
      mergeResult: null,
      hadRemote: false,
      restoredCleanly: false,
      skippedUpload: false,
      error: ownershipError,
    };
  }

  let remoteSnapshot: ZenbaseDocument<CloudSyncSnapshotDoc> | null = null;
  if (options.remoteSnapshotOverride !== undefined) {
    remoteSnapshot = options.remoteSnapshotOverride;
    if (remoteSnapshot) {
      recordSnapshotInCache(user.id, remoteSnapshot);
    }
  } else {
    const existing = await fetchCloudSnapshot(user.id, { force: options.force ?? true });
    if (existing.error) {
      return {
        meta: null,
        mergeResult: null,
        hadRemote: false,
        restoredCleanly: false,
        skippedUpload: false,
        error: existing.error,
      };
    }
    remoteSnapshot = existing.snapshot;
  }

  const localHasData = await hasLocalBusinessData();

  // Si la base locale est vierge (ex. après déconnexion d'un compte précédent) et qu'une sauvegarde
  // cloud existe pour le compte entrant, on restaure proprement sans pousser un état vide.
  if (!localHasData && remoteSnapshot?.payload) {
    const restored = await restoreSnapshotIntoLocalDb(user.id, remoteSnapshot);
    writePersistedDirtyFlag(user.id, false);
    return {
      meta: restored,
      mergeResult: null,
      hadRemote: true,
      restoredCleanly: true,
      skippedUpload: true,
      error: null,
    };
  }

  const preMergeLocal = await buildSnapshotDocument(user, deviceId);
  const remoteHash = remoteSnapshot?.payload ? getSnapshotPayloadHash(remoteSnapshot) : null;

  // Si les données locales et distantes sont déjà strictement identiques : 0 fusion et 0 écriture cloud !
  if (remoteSnapshot?.payload && remoteHash && preMergeLocal.payloadHash === remoteHash) {
    await bindLocalDataOwner(user.id);
    writePersistedDirtyFlag(user.id, false);
    const meta = recordSnapshotInCache(user.id, remoteSnapshot);
    return {
      meta,
      mergeResult: null,
      hadRemote: true,
      restoredCleanly: false,
      skippedUpload: true,
      error: null,
    };
  }

  let mergeResult: MergeResult | null = null;

  if (remoteSnapshot?.payload) {
    const normalizedRemote = normalizePayload(remoteSnapshot.payload);
    const remotePayload: P2PSyncPayload = {
      version: remoteSnapshot.version || 1,
      appName: 'OffAccount',
      syncedAt: remoteSnapshot.synced_at || remoteSnapshot.updated_at,
      deviceId: remoteSnapshot.device_id || 'cloud',
      data: normalizedRemote,
    };

    mergeResult = await runWithoutDirtyTracking(() => mergeDatabases(remotePayload));
  }

  await bindLocalDataOwner(user.id);

  const postMergeLocal = await buildSnapshotDocument(user, deviceId);

  // Si après fusion l'état local correspond déjà exactement au snapshot cloud : pas besoin d'uploader !
  if (remoteSnapshot && remoteHash && postMergeLocal.payloadHash === remoteHash) {
    writePersistedDirtyFlag(user.id, false);
    const meta = recordSnapshotInCache(user.id, remoteSnapshot);
    return {
      meta,
      mergeResult,
      hadRemote: true,
      restoredCleanly: false,
      skippedUpload: true,
      error: null,
    };
  }

  const saved = await saveSnapshotToCloud(user.id, remoteSnapshot?.id ?? null, postMergeLocal.doc);

  if (saved.error) {
    return {
      meta: null,
      mergeResult,
      hadRemote: Boolean(remoteSnapshot),
      restoredCleanly: false,
      skippedUpload: false,
      error: saved.error,
    };
  }

  writePersistedDirtyFlag(user.id, false);

  return {
    meta: saved.meta,
    mergeResult,
    hadRemote: Boolean(remoteSnapshot),
    restoredCleanly: false,
    skippedUpload: false,
    error: null,
  };
}

/**
 * Traite un événement Realtime (`record.created` / `record.updated`) reçu via WebSocket/SSE
 * sans effectuer de requête `GET` supplémentaire.
 */
export async function applyRealtimeSnapshotRecord(
  user: ZenbaseUser,
  deviceId: string,
  record: ZenbaseDocument<CloudSyncSnapshotDoc>,
): Promise<{
  applied: boolean;
  meta: CloudSnapshotMeta | null;
  mergeResult: MergeResult | null;
  restoredCleanly: boolean;
  skippedUpload: boolean;
  error: string | null;
}> {
  if (record.user_id !== user.id) {
    return {
      applied: false,
      meta: null,
      mergeResult: null,
      restoredCleanly: false,
      skippedUpload: true,
      error: null,
    };
  }

  // Ignorer l'écho de nos propres envois depuis cet appareil
  if (record.device_id === deviceId) {
    const meta = recordSnapshotInCache(user.id, record);
    return {
      applied: false,
      meta,
      mergeResult: null,
      restoredCleanly: false,
      skippedUpload: true,
      error: null,
    };
  }

  const incomingHash = getSnapshotPayloadHash(record);
  const cached = readCachedSyncState(user.id);
  if (cached && cached.payloadHash === incomingHash) {
    const meta = recordSnapshotInCache(user.id, record);
    return {
      applied: false,
      meta,
      mergeResult: null,
      restoredCleanly: false,
      skippedUpload: true,
      error: null,
    };
  }

  const result = await syncBidirectionalWithCloud(user, deviceId, {
    remoteSnapshotOverride: record,
  });

  return {
    applied: !result.error,
    meta: result.meta,
    mergeResult: result.mergeResult,
    restoredCleanly: result.restoredCleanly,
    skippedUpload: result.skippedUpload,
    error: result.error,
  };
}

async function restoreSnapshotIntoLocalDb(
  userId: string,
  remoteSnapshot: ZenbaseDocument<CloudSyncSnapshotDoc>,
): Promise<CloudSnapshotMeta> {
  const data = remoteSnapshot.payload;
  const accounts = (Array.isArray(data.accounts) ? data.accounts : []) as unknown as Account[];
  const transactions = (Array.isArray(data.transactions) ? data.transactions : []) as unknown as Transaction[];
  const shoppingLists = (Array.isArray(data.shoppingLists) ? data.shoppingLists : []) as unknown as ShoppingList[];
  const shoppingItems = (Array.isArray(data.shoppingItems) ? data.shoppingItems : []) as unknown as ShoppingItem[];
  const debts = (Array.isArray(data.debts) ? data.debts : []) as unknown as Debt[];
  const rawSettings = (Array.isArray(data.settings) ? data.settings : []) as unknown as AppSettings[];
  const rawCategories = (Array.isArray(data.categories) ? data.categories : []) as unknown as Category[];
  const productPrices = (Array.isArray(data.productPrices) ? data.productPrices : []) as unknown as ProductPrice[];
  const wishlistCategories = (
    Array.isArray(data.wishlistCategories) ? data.wishlistCategories : []
  ) as unknown as WishlistCategory[];
  const wishlistItems = (Array.isArray(data.wishlistItems) ? data.wishlistItems : []) as unknown as WishlistItem[];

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
  return recordSnapshotInCache(userId, remoteSnapshot);
}

export async function restoreLocalFromCloud(
  user: ZenbaseUser,
): Promise<{ meta: CloudSnapshotMeta | null; error: string | null }> {
  const existing = await fetchCloudSnapshot(user.id, { force: true });
  if (existing.error) {
    return { meta: null, error: existing.error };
  }

  const remoteSnapshot = existing.snapshot;
  if (!remoteSnapshot?.payload) {
    return { meta: null, error: 'Aucune donnée synchronisée trouvée dans le cloud pour ce compte.' };
  }

  const meta = await restoreSnapshotIntoLocalDb(user.id, remoteSnapshot);
  writePersistedDirtyFlag(user.id, false);
  return { meta, error: null };
}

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
    const { data, error } = await zb
      .collection<UserProfileDoc>(PROFILES_COLLECTION)
      .where('user_id', '==', userId)
      .first();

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

  // Réutilise le profil en cache s'il existe déjà pour éviter un GET avant PATCH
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
    const { data, error } = await zb
      .collection<UserProfileDoc>(PROFILES_COLLECTION)
      .upsert(existingProfile.id, payload, false);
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
    const { data, error } = await zb
      .collection<DeletedAccountDoc>(DELETED_ACCOUNTS_COLLECTION)
      .where('user_id', '==', userId)
      .first();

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
 * Supprime définitivement les données cloud de l'utilisateur (snapshots + profil),
 * tente la suppression directe du compte via l'API Zenbase, et enregistre un marqueur
 * de suppression si la suppression directe côté auth n'est pas exposée par le serveur.
 */
export async function deleteUserCloudAccountAndData(
  user: ZenbaseUser,
): Promise<{ error: string | null; hardDeleted: boolean }> {
  const zb = requireZenbase();

  // 1. Supprimer tous les snapshots cloud de l'utilisateur
  const snapshotsResult = await zb
    .collection<CloudSyncSnapshotDoc>(SYNC_COLLECTION)
    .where('user_id', '==', user.id)
    .get();
  if (snapshotsResult.error) {
    return { error: snapshotsResult.error, hardDeleted: false };
  }
  for (const doc of snapshotsResult.data) {
    const { error } = await zb.collection(SYNC_COLLECTION).delete(doc.id);
    if (error) {
      return { error: `Impossible de supprimer la sauvegarde cloud : ${error}`, hardDeleted: false };
    }
  }

  // 2. Supprimer tous les documents de profil cloud de l'utilisateur
  const profilesResult = await zb
    .collection<UserProfileDoc>(PROFILES_COLLECTION)
    .where('user_id', '==', user.id)
    .get();
  if (profilesResult.error) {
    return { error: profilesResult.error, hardDeleted: false };
  }
  for (const doc of profilesResult.data) {
    const { error } = await zb.collection(PROFILES_COLLECTION).delete(doc.id);
    if (error) {
      return { error: `Impossible de supprimer le profil cloud : ${error}`, hardDeleted: false };
    }
  }

  // 3. Tenter la suppression directe du compte via DELETE /api/v1/auth/user si disponible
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

  // 4. Si le serveur ne propose pas encore DELETE /auth/user, enregistrer la suppression
  //    dans `deleted_accounts` pour bloquer toute reconnexion ultérieure et tracer la demande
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
