import type { SyncOutboxOp, SyncTableName } from './syncTypes';

/**
 * Suivi granulaire des mutations locales IndexedDB (Dexie) pour la synchronisation par table.
 * Permet :
 * - d'ignorer les écritures internes (pull distant, restauration, purge, initialisation) via `runWithoutDirtyTracking` ;
 * - de notifier le contexte React dès qu'une ou plusieurs entrées ont été écrites dans `syncOutbox`.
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

export interface LocalMutationEvent {
  tableName: SyncTableName;
  localId: string;
  op: SyncOutboxOp;
  updatedAt: string;
}

type LocalChangeListener = (events: LocalMutationEvent[]) => void;

let suppressDepth = 0;
let notificationScheduled = false;
let pendingEvents: LocalMutationEvent[] = [];
const listeners = new Set<LocalChangeListener>();

/**
 * Exécute une opération interne (fusion distante, restauration, purge, initialisation)
 * sans enregistrer d'entrée dans `syncOutbox` ni marquer la base comme modifiée.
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

export function shouldIgnoreLocalMutation(tableName: string, primaryKey?: unknown): boolean {
  if (suppressDepth > 0) return true;
  if (
    tableName === 'settings' &&
    typeof primaryKey === 'string' &&
    SYSTEM_SETTING_IDS.has(primaryKey)
  ) {
    return true;
  }
  return false;
}

/**
 * Notifie les abonnés qu'une ou plusieurs mutations ont été persistées dans `syncOutbox`.
 * Coalesce plusieurs notifications rapprochées dans la même micro-tâche.
 */
export function emitLocalOutboxCommitted(events: LocalMutationEvent[]): void {
  if (events.length === 0) return;
  pendingEvents.push(...events);

  if (notificationScheduled) return;
  notificationScheduled = true;

  const flush = () => {
    notificationScheduled = false;
    const batch = pendingEvents;
    pendingEvents = [];
    for (const listener of listeners) {
      try {
        listener(batch);
      } catch {
        // Ne jamais interrompre l'exécution applicative à cause d'un écouteur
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
