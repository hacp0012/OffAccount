/**
 * Suivi léger des mutations locales IndexedDB (Dexie) pour la synchronisation optimisée.
 * Permet de détecter si l'utilisateur a réellement modifié des données locales
 * (dirty flag) afin d'éviter tout appel serveur inutile et de regrouper (debounce/batch)
 * plusieurs écritures rapprochées en un seul envoi cloud.
 */

export const DIRTY_FLAG_KEY_PREFIX = 'offaccount_cloud_dirty_';
export const SYNC_CACHE_KEY_PREFIX = 'offaccount_cloud_sync_cache_';
export const PROFILE_CACHE_KEY_PREFIX = 'offaccount_cloud_profile_cache_';
export const DELETED_CHECK_KEY_PREFIX = 'offaccount_deleted_check_';
export const SESSION_VERIFIED_KEY_PREFIX = 'offaccount_session_verified_';

export const SYSTEM_SETTING_IDS = new Set([
  'app_initialized',
  'first_run_pending',
  'cloud_sync_owner',
]);

type LocalChangeListener = (tableName: string) => void;

let suppressDepth = 0;
let notificationScheduled = false;
let pendingTableName = '';
const listeners = new Set<LocalChangeListener>();

/**
 * Exécute une opération interne (fusion distante, restauration, purge, initialisation)
 * sans marquer la base locale comme modifiée par l'utilisateur.
 */
export async function runWithoutDirtyTracking<T>(fn: () => Promise<T>): Promise<T> {
  suppressDepth += 1;
  try {
    return await fn();
  } finally {
    suppressDepth = Math.max(0, suppressDepth - 1);
  }
}

export function isDirtyTrackingSuppressed(): boolean {
  return suppressDepth > 0;
}

/**
 * Appelé par les hooks Dexie lorsqu'une table métier locale est modifiée.
 * Coalesce plusieurs mutations synchrones dans une même micro-tâche.
 */
export function notifyLocalDbChange(tableName: string, primaryKey?: unknown): void {
  if (suppressDepth > 0) return;

  if (
    tableName === 'settings' &&
    typeof primaryKey === 'string' &&
    SYSTEM_SETTING_IDS.has(primaryKey)
  ) {
    return;
  }

  pendingTableName = tableName;
  if (notificationScheduled) return;
  notificationScheduled = true;

  const flush = () => {
    notificationScheduled = false;
    const changedTable = pendingTableName;
    for (const listener of listeners) {
      try {
        listener(changedTable);
      } catch {
        // Ne jamais interrompre une transaction Dexie à cause d'un écouteur
      }
    }
  };

  if (typeof queueMicrotask === 'function') {
    queueMicrotask(flush);
  } else {
    void Promise.resolve().then(flush);
  }
}

export function subscribeLocalDbChanges(listener: LocalChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function readPersistedDirtyFlag(userId: string | undefined): boolean {
  if (!userId) return false;
  try {
    return localStorage.getItem(`${DIRTY_FLAG_KEY_PREFIX}${userId}`) === '1';
  } catch {
    return false;
  }
}

export function writePersistedDirtyFlag(userId: string, dirty: boolean): void {
  try {
    const key = `${DIRTY_FLAG_KEY_PREFIX}${userId}`;
    if (dirty) {
      localStorage.setItem(key, '1');
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage quota / private mode errors
  }
}
