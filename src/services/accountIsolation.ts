import { db, resetDatabaseToBlank } from '../db/database';
import {
  DELETED_CHECK_KEY_PREFIX,
  DIRTY_FLAG_KEY_PREFIX,
  PROFILE_CACHE_KEY_PREFIX,
  runWithoutDirtyTracking,
  SESSION_VERIFIED_KEY_PREFIX,
  SYNC_CACHE_KEY_PREFIX,
} from './localMutationTracker';

export const TOKEN_STORAGE_KEY = 'offaccount_zenbase_token';
export const USER_STORAGE_KEY = 'offaccount_zenbase_user';
export const LOCAL_DATA_OWNER_STORAGE_KEY = 'offaccount_local_data_owner_id';
export const LAST_SYNC_KEY_PREFIX = 'offaccount_cloud_last_sync_';
export const SYNC_QUEUE_STORAGE_KEY = 'offaccount_cloud_sync_queue';
export const CLOUD_OWNER_SETTING_ID = 'cloud_sync_owner';

/**
 * Lit l'identifiant du propriétaire local dans `localStorage`.
 */
export function getStoredLocalOwnerId(): string | null {
  try {
    return localStorage.getItem(LOCAL_DATA_OWNER_STORAGE_KEY) || null;
  } catch {
    return null;
  }
}

/**
 * Lit l'identifiant du propriétaire local depuis `localStorage` ET IndexedDB (`db.settings`)
 * afin de détecter un changement de compte même si l'un des deux stockages a été partiellement vidé.
 */
export async function getEffectiveLocalOwnerId(): Promise<string | null> {
  const fromStorage = getStoredLocalOwnerId();
  try {
    const setting = await db.settings.get(CLOUD_OWNER_SETTING_ID);
    const fromDb = setting?.ownerUserId?.trim() || null;
    return fromDb ?? fromStorage;
  } catch {
    return fromStorage;
  }
}

/**
 * Associe explicitement le stockage local (localStorage + IndexedDB) à un `userId`.
 */
export async function bindLocalDataOwner(userId: string): Promise<void> {
  try {
    localStorage.setItem(LOCAL_DATA_OWNER_STORAGE_KEY, userId);
  } catch {
    // Ignore storage errors
  }

  try {
    await runWithoutDirtyTracking(async () => {
      const defaultConfig = await db.settings.get('default_config');
      await db.settings.put({
        id: CLOUD_OWNER_SETTING_ID,
        defaultCurrency: defaultConfig?.defaultCurrency ?? 'FRw',
        ownerUserId: userId,
      });
    });
  } catch {
    // Ignore IndexedDB errors
  }
}

/**
 * Indique si la base IndexedDB contient déjà des données métier utilisateur
 * (hors catégories par défaut et configuration système).
 */
export async function hasLocalBusinessData(): Promise<boolean> {
  const counts = await Promise.all([
    db.accounts.count(),
    db.transactions.count(),
    db.shoppingLists.count(),
    db.shoppingItems.count(),
    db.debts.count(),
    db.productPrices.count(),
    db.wishlistCategories.count(),
    db.wishlistItems.count(),
  ]);
  return counts.some((count) => count > 0);
}

function removeKeysByPrefixes(storage: Storage, prefixes: string[], keepSuffix?: string): void {
  const keysToRemove: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key) continue;
    for (const prefix of prefixes) {
      if (key.startsWith(prefix) && (!keepSuffix || key !== `${prefix}${keepSuffix}`)) {
        keysToRemove.push(key);
        break;
      }
    }
  }
  for (const key of keysToRemove) {
    storage.removeItem(key);
  }
}

const ACCOUNT_CACHE_PREFIXES = [
  LAST_SYNC_KEY_PREFIX,
  DIRTY_FLAG_KEY_PREFIX,
  SYNC_CACHE_KEY_PREFIX,
  PROFILE_CACHE_KEY_PREFIX,
  DELETED_CHECK_KEY_PREFIX,
  SESSION_VERIFIED_KEY_PREFIX,
];

/**
 * Supprime toutes les clés `localStorage` et `sessionStorage` liées à la session,
 * à la synchronisation, aux caches et aux files d'attente d'un compte.
 */
export function clearAccountLocalStorageCaches(): void {
  try {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    localStorage.removeItem(USER_STORAGE_KEY);
    localStorage.removeItem(LOCAL_DATA_OWNER_STORAGE_KEY);
    localStorage.removeItem(SYNC_QUEUE_STORAGE_KEY);
    removeKeysByPrefixes(localStorage, ACCOUNT_CACHE_PREFIXES);
  } catch {
    // Ignore private mode / storage errors
  }

  try {
    removeKeysByPrefixes(sessionStorage, ACCOUNT_CACHE_PREFIXES);
  } catch {
    // Ignore private mode / storage errors
  }
}

/**
 * Purge complète du stockage local (IndexedDB + caches de session + files de synchro)
 * exécutée à la déconnexion, à la suppression de compte ou lors d'un changement de compte.
 */
export async function purgeAllLocalAccountData(): Promise<void> {
  clearAccountLocalStorageCaches();
  await resetDatabaseToBlank();
}

export interface IncomingAccountCheckResult {
  switchedFromUserId: string | null;
  wasPurged: boolean;
  localWasEmpty: boolean;
}

/**
 * Vérifie l'identité du compte entrant (`incomingUserId`) avant toute synchronisation ascendante.
 * Si des données locales appartiennent à un autre compte (`Compte A != Compte B`),
 * elles sont immédiatement purgées avant d'associer le stockage local au Compte B.
 */
export async function ensureLocalStoreIsolatedForUser(
  incomingUserId: string,
): Promise<IncomingAccountCheckResult> {
  const previousOwnerId = await getEffectiveLocalOwnerId();

  if (previousOwnerId && previousOwnerId !== incomingUserId) {
    // Changement de compte détecté : purge stricte avant toute opération
    await resetDatabaseToBlank();
    try {
      localStorage.removeItem(SYNC_QUEUE_STORAGE_KEY);
      removeKeysByPrefixes(localStorage, ACCOUNT_CACHE_PREFIXES, incomingUserId);
    } catch {
      // Ignore storage errors
    }

    try {
      removeKeysByPrefixes(sessionStorage, ACCOUNT_CACHE_PREFIXES, incomingUserId);
    } catch {
      // Ignore storage errors
    }

    await bindLocalDataOwner(incomingUserId);
    return {
      switchedFromUserId: previousOwnerId,
      wasPurged: true,
      localWasEmpty: true,
    };
  }

  const hasData = await hasLocalBusinessData();
  await bindLocalDataOwner(incomingUserId);

  return {
    switchedFromUserId: null,
    wasPurged: false,
    localWasEmpty: !hasData,
  };
}
