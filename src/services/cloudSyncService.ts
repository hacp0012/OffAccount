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
  counts: CloudSyncCounts;
  payload: P2PSyncPayload['data'];
}

export interface CloudSnapshotMeta {
  docId: string;
  syncedAt: string;
  deviceId: string;
  counts: CloudSyncCounts;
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

function sanitizeSettingsForSync(
  settings: (Record<string, unknown> & { id: string })[],
): (Record<string, unknown> & { id: string })[] {
  return settings.filter(
    (item) => item.id !== 'first_run_pending' && item.id !== CLOUD_OWNER_SETTING_ID,
  );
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

function extractSnapshotMeta(doc: ZenbaseDocument<CloudSyncSnapshotDoc>): CloudSnapshotMeta {
  return {
    docId: doc.id,
    syncedAt: doc.synced_at || doc.updated_at || doc.created_at,
    deviceId: doc.device_id || 'inconnu',
    counts: doc.counts ?? computeCounts(doc.payload),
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

export async function fetchCloudSnapshot(
  userId: string,
): Promise<{ snapshot: ZenbaseDocument<CloudSyncSnapshotDoc> | null; error: string | null }> {
  const zb = requireZenbase();
  const { data, error } = await zb
    .collection<CloudSyncSnapshotDoc>(SYNC_COLLECTION)
    .where('user_id', '==', userId)
    .orderBy('updated_at', 'desc')
    .first();

  if (error) {
    return { snapshot: null, error };
  }

  return { snapshot: data, error: null };
}

export async function fetchCloudSnapshotMeta(
  userId: string,
): Promise<{ meta: CloudSnapshotMeta | null; error: string | null }> {
  const { snapshot, error } = await fetchCloudSnapshot(userId);
  if (error) return { meta: null, error };
  if (!snapshot) return { meta: null, error: null };
  return { meta: extractSnapshotMeta(snapshot), error: null };
}

async function buildSnapshotDocument(
  user: ZenbaseUser,
  deviceId: string,
): Promise<CloudSyncSnapshotDoc> {
  const localExport = await exportLocalDatabaseForSync(deviceId);
  const sanitizedPayload: P2PSyncPayload['data'] = {
    ...localExport.data,
    settings: sanitizeSettingsForSync(localExport.data.settings) as P2PSyncPayload['data']['settings'],
  };

  return {
    user_id: user.id,
    user_email: user.email,
    version: localExport.version,
    device_id: deviceId,
    synced_at: new Date().toISOString(),
    counts: computeCounts(sanitizedPayload),
    payload: sanitizedPayload,
  };
}

async function saveSnapshotToCloud(
  existingDocId: string | null,
  doc: CloudSyncSnapshotDoc,
): Promise<{ meta: CloudSnapshotMeta | null; error: string | null }> {
  const zb = requireZenbase();
  const collection = zb.collection<CloudSyncSnapshotDoc>(SYNC_COLLECTION);

  if (existingDocId) {
    const { data, error } = await collection.replace(existingDocId, doc);
    if (error || !data) {
      return { meta: null, error: error ?? 'Impossible de mettre à jour la sauvegarde cloud.' };
    }
    return { meta: extractSnapshotMeta(data), error: null };
  }

  const created = await collection.create(doc);
  if (created.error || !created.data) {
    return {
      meta: null,
      error: created.error ?? 'Impossible de créer la sauvegarde cloud.',
    };
  }

  return { meta: extractSnapshotMeta(created.data), error: null };
}

export async function pushLocalToCloud(
  user: ZenbaseUser,
  deviceId: string,
): Promise<{ meta: CloudSnapshotMeta | null; error: string | null }> {
  const ownershipError = await assertLocalOwnershipForPush(user);
  if (ownershipError) {
    return { meta: null, error: ownershipError };
  }

  const existing = await fetchCloudSnapshot(user.id);
  if (existing.error) {
    return { meta: null, error: existing.error };
  }

  const doc = await buildSnapshotDocument(user, deviceId);
  const saved = await saveSnapshotToCloud(existing.snapshot?.id ?? null, doc);
  if (!saved.error) {
    await bindLocalDataOwner(user.id);
  }
  return saved;
}

export async function syncBidirectionalWithCloud(
  user: ZenbaseUser,
  deviceId: string,
): Promise<{
  meta: CloudSnapshotMeta | null;
  mergeResult: MergeResult | null;
  hadRemote: boolean;
  restoredCleanly: boolean;
  error: string | null;
}> {
  const ownershipError = await assertLocalOwnershipForPush(user);
  if (ownershipError) {
    return {
      meta: null,
      mergeResult: null,
      hadRemote: false,
      restoredCleanly: false,
      error: ownershipError,
    };
  }

  const existing = await fetchCloudSnapshot(user.id);
  if (existing.error) {
    return {
      meta: null,
      mergeResult: null,
      hadRemote: false,
      restoredCleanly: false,
      error: existing.error,
    };
  }

  const remoteSnapshot = existing.snapshot;
  const localHasData = await hasLocalBusinessData();

  // Si la base locale est vierge (ex. après déconnexion d'un compte précédent) et qu'une sauvegarde
  // cloud existe pour le compte entrant, on restaure proprement sans pousser un état vide.
  if (!localHasData && remoteSnapshot?.payload) {
    const restored = await restoreSnapshotIntoLocalDb(user.id, remoteSnapshot);
    return {
      meta: restored,
      mergeResult: null,
      hadRemote: true,
      restoredCleanly: true,
      error: null,
    };
  }

  let mergeResult: MergeResult | null = null;

  if (remoteSnapshot?.payload) {
    const remotePayload: P2PSyncPayload = {
      version: remoteSnapshot.version || 1,
      appName: 'OffAccount',
      syncedAt: remoteSnapshot.synced_at || remoteSnapshot.updated_at,
      deviceId: remoteSnapshot.device_id || 'cloud',
      data: {
        accounts: Array.isArray(remoteSnapshot.payload.accounts) ? remoteSnapshot.payload.accounts : [],
        transactions: Array.isArray(remoteSnapshot.payload.transactions) ? remoteSnapshot.payload.transactions : [],
        shoppingLists: Array.isArray(remoteSnapshot.payload.shoppingLists) ? remoteSnapshot.payload.shoppingLists : [],
        shoppingItems: Array.isArray(remoteSnapshot.payload.shoppingItems) ? remoteSnapshot.payload.shoppingItems : [],
        debts: Array.isArray(remoteSnapshot.payload.debts) ? remoteSnapshot.payload.debts : [],
        settings: sanitizeSettingsForSync(
          Array.isArray(remoteSnapshot.payload.settings) ? remoteSnapshot.payload.settings : [],
        ) as P2PSyncPayload['data']['settings'],
        categories: Array.isArray(remoteSnapshot.payload.categories) ? remoteSnapshot.payload.categories : [],
        productPrices: Array.isArray(remoteSnapshot.payload.productPrices)
          ? remoteSnapshot.payload.productPrices
          : [],
        wishlistCategories: Array.isArray(remoteSnapshot.payload.wishlistCategories)
          ? remoteSnapshot.payload.wishlistCategories
          : [],
        wishlistItems: Array.isArray(remoteSnapshot.payload.wishlistItems)
          ? remoteSnapshot.payload.wishlistItems
          : [],
      },
    };

    mergeResult = await mergeDatabases(remotePayload);
  }

  await bindLocalDataOwner(user.id);

  const mergedDoc = await buildSnapshotDocument(user, deviceId);
  const saved = await saveSnapshotToCloud(remoteSnapshot?.id ?? null, mergedDoc);

  if (saved.error) {
    return {
      meta: null,
      mergeResult,
      hadRemote: Boolean(remoteSnapshot),
      restoredCleanly: false,
      error: saved.error,
    };
  }

  return {
    meta: saved.meta,
    mergeResult,
    hadRemote: Boolean(remoteSnapshot),
    restoredCleanly: false,
    error: null,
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

  const importedSettings = rawSettings.filter(
    (setting) =>
      setting.id !== 'app_initialized' &&
      setting.id !== 'first_run_pending' &&
      setting.id !== CLOUD_OWNER_SETTING_ID,
  );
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

  await bindLocalDataOwner(userId);
  return extractSnapshotMeta(remoteSnapshot);
}

export async function restoreLocalFromCloud(
  user: ZenbaseUser,
): Promise<{ meta: CloudSnapshotMeta | null; error: string | null }> {
  const existing = await fetchCloudSnapshot(user.id);
  if (existing.error) {
    return { meta: null, error: existing.error };
  }

  const remoteSnapshot = existing.snapshot;
  if (!remoteSnapshot?.payload) {
    return { meta: null, error: 'Aucune donnée synchronisée trouvée dans le cloud pour ce compte.' };
  }

  const meta = await restoreSnapshotIntoLocalDb(user.id, remoteSnapshot);
  return { meta, error: null };
}

export async function fetchCloudProfile(
  userId: string,
): Promise<{ profile: ZenbaseDocument<UserProfileDoc> | null; error: string | null }> {
  const zb = requireZenbase();
  const { data, error } = await zb
    .collection<UserProfileDoc>(PROFILES_COLLECTION)
    .where('user_id', '==', userId)
    .first();

  if (error) return { profile: null, error };
  return { profile: data, error: null };
}

export async function upsertCloudProfile(
  user: ZenbaseUser,
  updates: { display_name?: string; default_currency?: string },
): Promise<{ profile: ZenbaseDocument<UserProfileDoc> | null; error: string | null }> {
  const zb = requireZenbase();
  const existing = await fetchCloudProfile(user.id);
  if (existing.error) {
    return { profile: null, error: existing.error };
  }

  const payload: UserProfileDoc = {
    user_id: user.id,
    email: user.email,
    display_name: updates.display_name ?? existing.profile?.display_name ?? '',
    default_currency: updates.default_currency ?? existing.profile?.default_currency ?? 'FRw',
    updated_at: new Date().toISOString(),
  };

  if (existing.profile?.id) {
    const { data, error } = await zb
      .collection<UserProfileDoc>(PROFILES_COLLECTION)
      .update(existing.profile.id, payload);
    return { profile: data, error };
  }

  const created = await zb.collection<UserProfileDoc>(PROFILES_COLLECTION).create(payload);
  return { profile: created.data, error: created.error };
}

export async function isAccountMarkedDeleted(userId: string): Promise<boolean> {
  const zb = requireZenbase();
  const { data, error } = await zb
    .collection<DeletedAccountDoc>(DELETED_ACCOUNTS_COLLECTION)
    .where('user_id', '==', userId)
    .first();

  if (error) return false;
  return Boolean(data);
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

  return { error: null, hardDeleted };
}
