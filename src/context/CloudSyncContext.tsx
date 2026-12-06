import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { ZenbaseRealtimeDbEvent, ZenbaseRealtimeStatus } from '@hacp0012/zenbase-sdk';
import { db } from '../db/database';
import { useAuth } from './AuthContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { zb } from '../lib/zenbase';
import type { MergeResult } from '../utils/mergeDatabases';
import {
  applyRealtimeDeletionEvent,
  applyRealtimeEntityEvent,
  fetchCloudTableCounts,
  getOrCreateDeviceId,
  pushLocalToCloud,
  readCachedCloudMeta,
  restoreLocalFromCloud,
  SYNC_DELETIONS_COLLECTION,
  SYNC_TABLES,
  syncBidirectionalWithCloud,
  type CloudDeletionDoc,
  type CloudEntityDoc,
  type CloudSyncMeta,
} from '../services/cloudSyncService';
import {
  ensureLocalStoreIsolatedForUser,
  LAST_SYNC_KEY_PREFIX,
} from '../services/accountIsolation';
import {
  subscribeLocalDbChanges,
  writePersistedDirtyFlag,
} from '../services/localMutationTracker';

export type CloudSyncStatus = 'idle' | 'syncing' | 'success' | 'error';
export type CloudSyncMode = 'bidirectional' | 'push' | 'pull';

const AUTO_SYNC_KEY = 'offaccount_cloud_auto_sync';
const AUTO_PUSH_DEBOUNCE_MS = 1_500;
const AUTO_PUSH_MAX_WAIT_MS = 10_000;
const RECONNECT_COOLDOWN_MS = 10_000;
const MIN_OFFLINE_DURATION_FOR_PULL_MS = 5_000;

type QueuedRealtimeEvent =
  | { kind: 'entity'; collectionName: string; event: ZenbaseRealtimeDbEvent<CloudEntityDoc> }
  | { kind: 'deletion'; event: ZenbaseRealtimeDbEvent<CloudDeletionDoc> };

function readAutoSyncPreference(): boolean {
  try {
    const raw = localStorage.getItem(AUTO_SYNC_KEY);
    if (raw === null) return true;
    return raw === 'true';
  } catch {
    return true;
  }
}

function readLastSyncedAt(userId: string | undefined): string | null {
  if (!userId) return null;
  try {
    return localStorage.getItem(`${LAST_SYNC_KEY_PREFIX}${userId}`);
  } catch {
    return null;
  }
}

function writeLastSyncedAt(userId: string, iso: string): void {
  try {
    localStorage.setItem(`${LAST_SYNC_KEY_PREFIX}${userId}`, iso);
  } catch {
    // Ignore storage errors
  }
}

interface CloudSyncContextValue {
  status: CloudSyncStatus;
  statusMessage: string;
  error: string | null;
  lastSyncedAt: string | null;
  lastSyncMode: CloudSyncMode | null;
  lastMergeResult: MergeResult | null;
  cloudMeta: CloudSyncMeta | null;
  isCheckingCloud: boolean;
  autoSync: boolean;
  realtimeStatus: ZenbaseRealtimeStatus;
  hasPendingChanges: boolean;
  pendingOutboxCount: number;
  deviceId: string;
  isOnline: boolean;
  setAutoSync: (enabled: boolean) => void;
  checkCloudStatus: (force?: boolean) => Promise<void>;
  syncNow: () => Promise<boolean>;
  pushToCloud: (force?: boolean) => Promise<boolean>;
  pullFromCloud: () => Promise<boolean>;
  clearFeedback: () => void;
}

const CloudSyncContext = createContext<CloudSyncContextValue | null>(null);

export const CloudSyncProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, isAuthenticated, isLoading: isAuthLoading, isConfigured, sessionVersion } = useAuth();
  const isOnline = useOnlineStatus();
  const deviceId = useMemo(() => getOrCreateDeviceId(), []);
  const pendingOutboxCount = useLiveQuery(() => db.syncOutbox.count(), [], 0) ?? 0;

  const [status, setStatus] = useState<CloudSyncStatus>('idle');
  const [statusMessage, setStatusMessage] = useState<string>('Prêt pour la synchronisation cloud.');
  const [error, setError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [lastSyncMode, setLastSyncMode] = useState<CloudSyncMode | null>(null);
  const [lastMergeResult, setLastMergeResult] = useState<MergeResult | null>(null);
  const [cloudMeta, setCloudMeta] = useState<CloudSyncMeta | null>(null);
  const [isCheckingCloud, setIsCheckingCloud] = useState<boolean>(false);
  const [autoSync, setAutoSyncState] = useState<boolean>(() => readAutoSyncPreference());
  const [realtimeStatus, setRealtimeStatus] = useState<ZenbaseRealtimeStatus>('disconnected');

  const hasPendingChanges = isAuthenticated && pendingOutboxCount > 0;
  const hasPendingChangesRef = useRef<boolean>(hasPendingChanges);
  useEffect(() => {
    hasPendingChangesRef.current = hasPendingChanges;
    if (user?.id) {
      writePersistedDirtyFlag(user.id, pendingOutboxCount > 0);
    }
  }, [hasPendingChanges, pendingOutboxCount, user?.id]);

  const syncingRef = useRef<boolean>(false);
  const sessionVersionRef = useRef<number>(sessionVersion);
  const initializedSessionRef = useRef<string | null>(null);
  const offlineSinceRef = useRef<number | null>(isOnline ? null : Date.now());
  const lastAutoSyncAtRef = useRef<number>(0);

  // Timers debounce / batching pour le flush de l'outbox locale
  const debouncePushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const maxWaitPushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushAfterSyncRef = useRef<boolean>(false);

  // File FIFO pour traiter séquentiellement les événements Realtime sans jamais en perdre
  const realtimeQueueRef = useRef<QueuedRealtimeEvent[]>([]);
  const drainingRealtimeRef = useRef<boolean>(false);

  const clearScheduledPushes = useCallback(() => {
    if (debouncePushTimerRef.current) {
      clearTimeout(debouncePushTimerRef.current);
      debouncePushTimerRef.current = null;
    }
    if (maxWaitPushTimerRef.current) {
      clearTimeout(maxWaitPushTimerRef.current);
      maxWaitPushTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    sessionVersionRef.current = sessionVersion;
    syncingRef.current = false;
    flushAfterSyncRef.current = false;
    realtimeQueueRef.current = [];
    drainingRealtimeRef.current = false;
    clearScheduledPushes();
  }, [sessionVersion, clearScheduledPushes]);

  const setAutoSync = useCallback((enabled: boolean) => {
    setAutoSyncState(enabled);
    try {
      localStorage.setItem(AUTO_SYNC_KEY, String(enabled));
    } catch {
      // Ignore storage errors
    }
  }, []);

  const clearFeedback = useCallback(() => {
    setStatus('idle');
    setError(null);
    setStatusMessage('Prêt pour la synchronisation cloud.');
  }, []);

  const checkCloudStatus = useCallback(
    async (force = false) => {
      if (!user || !isConfigured || !isOnline || syncingRef.current) return;
      const expectedSession = sessionVersionRef.current;
      setIsCheckingCloud(true);
      try {
        const { meta, error: fetchError } = await fetchCloudTableCounts(user.id, { force, deviceId });
        if (sessionVersionRef.current !== expectedSession) return;
        if (fetchError) {
          setError(fetchError);
        } else {
          setError(null);
          setCloudMeta(meta);
          if (meta?.syncedAt && !readLastSyncedAt(user.id)) {
            setLastSyncedAt(meta.syncedAt);
          }
        }
      } finally {
        if (sessionVersionRef.current === expectedSession) {
          setIsCheckingCloud(false);
        }
      }
    },
    [user, isConfigured, isOnline, deviceId],
  );

  const processDeferredWorkRef = useRef<() => void>(() => {});

  const syncNow = useCallback(async (): Promise<boolean> => {
    if (!user) {
      setStatus('error');
      setError('Connectez-vous à votre compte Zenbase pour synchroniser vos données.');
      setStatusMessage('Connexion requise.');
      return false;
    }
    if (!isConfigured) {
      setStatus('error');
      setError('Zenbase n’est pas configuré dans le fichier .env.');
      setStatusMessage('Configuration manquante.');
      return false;
    }
    if (!isOnline) {
      setStatus('error');
      setError('Vous êtes hors ligne. Reconnectez-vous à Internet pour synchroniser.');
      setStatusMessage('Hors ligne.');
      return false;
    }
    if (syncingRef.current) return false;

    clearScheduledPushes();
    const expectedSession = sessionVersionRef.current;
    syncingRef.current = true;
    setStatus('syncing');
    setError(null);
    setStatusMessage('Synchronisation incrémentale des tables avec Zenbase…');

    try {
      await ensureLocalStoreIsolatedForUser(user.id);
      if (sessionVersionRef.current !== expectedSession) return false;

      const result = await syncBidirectionalWithCloud(user, deviceId, { force: true });
      if (sessionVersionRef.current !== expectedSession) return false;

      if (result.error) {
        setStatus('error');
        setError(result.error);
        setStatusMessage('Échec de la synchronisation cloud.');
        return false;
      }

      const nowIso = result.meta?.syncedAt ?? new Date().toISOString();
      lastAutoSyncAtRef.current = Date.now();
      setCloudMeta(result.meta);
      setLastSyncedAt(nowIso);
      setLastSyncMode(result.restoredCleanly ? 'pull' : 'bidirectional');
      setLastMergeResult(result.mergeResult);
      writeLastSyncedAt(user.id, nowIso);
      setStatus('success');

      const totalApplied = result.mergeResult
        ? result.mergeResult.added + result.mergeResult.updated + result.mergeResult.deleted
        : 0;

      if (result.migratedFromLegacy) {
        setStatusMessage('Données migrées vers la synchronisation par table avec succès.');
      } else if (result.restoredCleanly) {
        setStatusMessage('Données de votre compte chargées depuis le cloud Zenbase.');
      } else if (result.pushedCount > 0 && totalApplied > 0) {
        setStatusMessage(
          `Synchronisé : ${result.pushedCount} envoi${result.pushedCount > 1 ? 's' : ''} et ${totalApplied} mise${totalApplied > 1 ? 's' : ''} à jour reçue${totalApplied > 1 ? 's' : ''}.`,
        );
      } else if (result.pushedCount > 0) {
        setStatusMessage(
          `${result.pushedCount} modification${result.pushedCount > 1 ? 's' : ''} envoyée${result.pushedCount > 1 ? 's' : ''} vers Zenbase.`,
        );
      } else if (totalApplied > 0) {
        setStatusMessage(
          `${totalApplied} changement${totalApplied > 1 ? 's' : ''} cloud appliqué${totalApplied > 1 ? 's' : ''} localement.`,
        );
      } else {
        setStatusMessage('Toutes vos tables sont à jour avec Zenbase.');
      }

      return true;
    } catch (err) {
      if (sessionVersionRef.current !== expectedSession) return false;
      const message = err instanceof Error ? err.message : 'Erreur inconnue lors de la synchronisation.';
      setStatus('error');
      setError(message);
      setStatusMessage('Erreur lors de la synchronisation.');
      return false;
    } finally {
      if (sessionVersionRef.current === expectedSession) {
        syncingRef.current = false;
        processDeferredWorkRef.current();
      }
    }
  }, [user, isConfigured, isOnline, deviceId, clearScheduledPushes]);

  const pushToCloud = useCallback(
    async (force = true): Promise<boolean> => {
      if (!user || !isConfigured || !isOnline) {
        if (force) {
          setStatus('error');
          setError(!isOnline ? 'Connexion Internet requise.' : 'Connexion au compte Zenbase requise.');
          setStatusMessage('Envoi impossible.');
        }
        return false;
      }
      if (syncingRef.current) {
        if (!force) {
          flushAfterSyncRef.current = true;
        }
        return false;
      }

      clearScheduledPushes();
      const expectedSession = sessionVersionRef.current;
      syncingRef.current = true;
      setStatus('syncing');
      setError(null);
      setStatusMessage(
        force
          ? 'Alignement des tables serveur sur la base locale…'
          : 'Envoi des éléments modifiés vers Zenbase…',
      );

      try {
        const result = await pushLocalToCloud(user, deviceId, { force });
        if (sessionVersionRef.current !== expectedSession) return false;

        if (result.error) {
          setStatus('error');
          setError(result.error);
          setStatusMessage('Échec de l’envoi vers le cloud.');
          return false;
        }

        const nowIso = result.meta?.syncedAt ?? new Date().toISOString();
        lastAutoSyncAtRef.current = Date.now();
        setCloudMeta(result.meta);
        setLastSyncedAt(nowIso);
        setLastSyncMode('push');
        setLastMergeResult(null);
        writeLastSyncedAt(user.id, nowIso);
        setStatus('success');

        const upserts = result.pushedCount ?? 0;
        const deletes = result.deletedCount ?? 0;
        const total = upserts + deletes;

        setStatusMessage(
          result.skipped || total === 0
            ? 'Aucune nouvelle modification à envoyer (déjà à jour).'
            : force
              ? `Tables cloud alignées (${upserts} envoyé${upserts > 1 ? 's' : ''}, ${deletes} supprimé${deletes > 1 ? 's' : ''}).`
              : `${total} changement${total > 1 ? 's' : ''} synchronisé${total > 1 ? 's' : ''} avec Zenbase.`,
        );
        return true;
      } catch (err) {
        if (sessionVersionRef.current !== expectedSession) return false;
        setStatus('error');
        setError(err instanceof Error ? err.message : 'Erreur lors de l’envoi.');
        setStatusMessage('Échec de l’envoi.');
        return false;
      } finally {
        if (sessionVersionRef.current === expectedSession) {
          syncingRef.current = false;
          processDeferredWorkRef.current();
        }
      }
    },
    [user, isConfigured, isOnline, deviceId, clearScheduledPushes],
  );

  const pullFromCloud = useCallback(async (): Promise<boolean> => {
    if (!user || !isConfigured || !isOnline) {
      setStatus('error');
      setError(!isOnline ? 'Connexion Internet requise.' : 'Connexion au compte Zenbase requise.');
      setStatusMessage('Restauration impossible.');
      return false;
    }
    if (syncingRef.current) return false;

    clearScheduledPushes();
    const expectedSession = sessionVersionRef.current;
    syncingRef.current = true;
    setStatus('syncing');
    setError(null);
    setStatusMessage('Restauration des tables depuis Zenbase…');

    try {
      const result = await restoreLocalFromCloud(user);
      if (sessionVersionRef.current !== expectedSession) return false;

      if (result.error) {
        setStatus('error');
        setError(result.error);
        setStatusMessage('Échec de la restauration depuis le cloud.');
        return false;
      }

      const nowIso = new Date().toISOString();
      lastAutoSyncAtRef.current = Date.now();
      setCloudMeta(result.meta);
      setLastSyncedAt(nowIso);
      setLastSyncMode('pull');
      setLastMergeResult(null);
      writeLastSyncedAt(user.id, nowIso);
      setStatus('success');
      setStatusMessage('Base locale restaurée depuis vos tables cloud Zenbase.');
      return true;
    } catch (err) {
      if (sessionVersionRef.current !== expectedSession) return false;
      setStatus('error');
      setError(err instanceof Error ? err.message : 'Erreur lors de la restauration.');
      setStatusMessage('Échec de la restauration.');
      return false;
    } finally {
      if (sessionVersionRef.current === expectedSession) {
        syncingRef.current = false;
        processDeferredWorkRef.current();
      }
    }
  }, [user, isConfigured, isOnline, clearScheduledPushes]);

  const drainRealtimeQueue = useCallback(async () => {
    if (drainingRealtimeRef.current || syncingRef.current) return;
    if (!user || !isConfigured || !isOnline) return;
    if (realtimeQueueRef.current.length === 0) return;

    drainingRealtimeRef.current = true;
    const expectedSession = sessionVersionRef.current;

    try {
      let appliedCount = 0;
      let lastMeta: CloudSyncMeta | null = null;
      let lastAction: 'added' | 'updated' | 'deleted' | undefined;

      while (realtimeQueueRef.current.length > 0) {
        if (sessionVersionRef.current !== expectedSession) return;
        const next = realtimeQueueRef.current.shift();
        if (!next) break;

        const res =
          next.kind === 'entity'
            ? await applyRealtimeEntityEvent(user, deviceId, next.collectionName, next.event)
            : await applyRealtimeDeletionEvent(user, deviceId, next.event);

        if (sessionVersionRef.current !== expectedSession) return;
        if (res.meta) lastMeta = res.meta;
        if (res.applied) {
          appliedCount += 1;
          lastAction = res.action;
        }
      }

      if (lastMeta) {
        setCloudMeta(lastMeta);
      }

      if (appliedCount > 0) {
        const nowIso = lastMeta?.syncedAt ?? new Date().toISOString();
        lastAutoSyncAtRef.current = Date.now();
        setLastSyncedAt(nowIso);
        setLastSyncMode('bidirectional');
        writeLastSyncedAt(user.id, nowIso);
        setError(null);
        setStatus('success');
        setStatusMessage(
          appliedCount === 1
            ? lastAction === 'deleted'
              ? 'Suppression temps réel appliquée depuis un autre appareil.'
              : 'Mise à jour temps réel reçue depuis un autre appareil.'
            : `${appliedCount} mises à jour temps réel appliquées.`,
        );
      }
    } catch {
      // Ne pas afficher d'erreur bloquante sur un événement temps réel ponctuel
    } finally {
      if (sessionVersionRef.current === expectedSession) {
        drainingRealtimeRef.current = false;
        if (realtimeQueueRef.current.length > 0 && !syncingRef.current) {
          void drainRealtimeQueue();
        }
      }
    }
  }, [user, isConfigured, isOnline, deviceId]);

  const scheduleDebouncedPush = useCallback(() => {
    if (!isAuthenticated || !user || !autoSync || !isOnline || !isConfigured) return;

    if (debouncePushTimerRef.current) {
      clearTimeout(debouncePushTimerRef.current);
    }

    const triggerFlush = () => {
      clearScheduledPushes();
      void pushToCloud(false);
    };

    debouncePushTimerRef.current = setTimeout(triggerFlush, AUTO_PUSH_DEBOUNCE_MS);

    if (!maxWaitPushTimerRef.current) {
      maxWaitPushTimerRef.current = setTimeout(triggerFlush, AUTO_PUSH_MAX_WAIT_MS);
    }
  }, [isAuthenticated, user, autoSync, isOnline, isConfigured, clearScheduledPushes, pushToCloud]);

  useEffect(() => {
    processDeferredWorkRef.current = () => {
      if (realtimeQueueRef.current.length > 0) {
        void drainRealtimeQueue();
      }
      if (flushAfterSyncRef.current && hasPendingChangesRef.current) {
        flushAfterSyncRef.current = false;
        scheduleDebouncedPush();
      }
    };
  }, [drainRealtimeQueue, scheduleDebouncedPush]);

  // 1. Écoute des écritures dans `syncOutbox` -> envoi granulaire rapide (debounce 1.5s)
  useEffect(() => {
    if (!isAuthenticated || !user) return;

    const unsubscribe = subscribeLocalDbChanges(() => {
      if (autoSync && isOnline && isConfigured) {
        scheduleDebouncedPush();
      }
    });

    return () => {
      unsubscribe();
    };
  }, [isAuthenticated, user, autoSync, isOnline, isConfigured, scheduleDebouncedPush]);

  // 2. Initialisation de session (attend la fin du bootstrap Auth -> 0 double synchro)
  useEffect(() => {
    if (isAuthLoading) return;

    if (!isAuthenticated || !user) {
      syncingRef.current = false;
      realtimeQueueRef.current = [];
      drainingRealtimeRef.current = false;
      clearScheduledPushes();
      setCloudMeta(null);
      setLastSyncedAt(null);
      setLastMergeResult(null);
      setLastSyncMode(null);
      setStatus('idle');
      setError(null);
      setIsCheckingCloud(false);
      setRealtimeStatus('disconnected');
      setStatusMessage('Connectez-vous pour activer la synchronisation cloud.');
      initializedSessionRef.current = null;
      return;
    }

    const sessionKey = `${user.id}:${sessionVersion}`;
    if (initializedSessionRef.current === sessionKey) {
      return;
    }

    const cachedMeta = readCachedCloudMeta(user.id);
    setCloudMeta(cachedMeta);
    setLastMergeResult(null);
    setLastSyncMode(null);
    setError(null);
    setLastSyncedAt(readLastSyncedAt(user.id) ?? cachedMeta?.syncedAt ?? null);

    if (!isOnline || !isConfigured) {
      return;
    }

    initializedSessionRef.current = sessionKey;
    if (autoSync) {
      void syncNow();
    } else if (!cachedMeta) {
      void checkCloudStatus(false);
    }
  }, [
    isAuthLoading,
    isAuthenticated,
    user,
    sessionVersion,
    isOnline,
    isConfigured,
    autoSync,
    syncNow,
    checkCloudStatus,
    clearScheduledPushes,
  ]);

  // 3. Abonnement Zenbase Realtime multiplexé sur les 10 collections `oa_*` + `oa_sync_deletions`
  useEffect(() => {
    if (isAuthLoading || !zb || !isAuthenticated || !user || !isConfigured || !isOnline || !autoSync) {
      if (zb && (!isAuthenticated || !isOnline || !autoSync)) {
        zb.realtime.disconnect();
      }
      setRealtimeStatus('disconnected');
      realtimeQueueRef.current = [];
      return;
    }

    let cancelled = false;
    const unsubscribers: Array<() => void> = [];

    const unsubscribeStatus = zb.realtime.onStatusChange((nextStatus) => {
      if (!cancelled) {
        setRealtimeStatus(nextStatus);
      }
    });
    setRealtimeStatus(zb.realtime.getStatus());

    const subscribeAll = async () => {
      try {
        const entityPromises = SYNC_TABLES.map(({ collectionName }) =>
          zb!
            .collection<CloudEntityDoc>(collectionName)
            .where('user_id', '==', user.id)
            .subscribe(
              (event) => {
                if (cancelled) return;
                if (
                  event.event !== 'record.created' &&
                  event.event !== 'record.updated' &&
                  event.event !== 'record.deleted'
                ) {
                  return;
                }
                if (event.record && event.record.device_id === deviceId) return;
                realtimeQueueRef.current.push({
                  kind: 'entity',
                  collectionName,
                  event,
                });
                void drainRealtimeQueue();
              },
              { events: ['record.created', 'record.updated', 'record.deleted'] },
            ),
        );

        const deletionsPromise = zb!
          .collection<CloudDeletionDoc>(SYNC_DELETIONS_COLLECTION)
          .where('user_id', '==', user.id)
          .subscribe(
            (event) => {
              if (cancelled) return;
              if (event.event !== 'record.created' && event.event !== 'record.updated') return;
              if (event.record && event.record.device_id === deviceId) return;
              realtimeQueueRef.current.push({
                kind: 'deletion',
                event,
              });
              void drainRealtimeQueue();
            },
            { events: ['record.created', 'record.updated'] },
          );

        const subs = await Promise.all([...entityPromises, deletionsPromise]);
        if (cancelled) {
          for (const unsub of subs) unsub();
        } else {
          unsubscribers.push(...subs);
        }
      } catch {
        if (!cancelled) {
          setRealtimeStatus('error');
        }
      }
    };

    void subscribeAll();

    return () => {
      cancelled = true;
      unsubscribeStatus();
      for (const unsub of unsubscribers) {
        try {
          unsub();
        } catch {
          // Ignore unsubscribe errors
        }
      }
    };
  }, [
    isAuthLoading,
    isAuthenticated,
    user,
    isConfigured,
    isOnline,
    autoSync,
    deviceId,
    drainRealtimeQueue,
  ]);

  // 4. Synchronisation intelligente au retour en ligne
  useEffect(() => {
    if (!isOnline) {
      if (offlineSinceRef.current === null) {
        offlineSinceRef.current = Date.now();
      }
      clearScheduledPushes();
      return;
    }

    const offlineSince = offlineSinceRef.current;
    offlineSinceRef.current = null;

    if (
      offlineSince === null ||
      isAuthLoading ||
      !isAuthenticated ||
      !user ||
      !autoSync ||
      !isConfigured
    ) {
      return;
    }

    const offlineDurationMs = Date.now() - offlineSince;
    const elapsedSinceLastSync = Date.now() - lastAutoSyncAtRef.current;

    if (hasPendingChangesRef.current) {
      if (offlineDurationMs >= MIN_OFFLINE_DURATION_FOR_PULL_MS) {
        void syncNow();
      } else {
        void pushToCloud(false);
      }
      return;
    }

    if (
      offlineDurationMs >= MIN_OFFLINE_DURATION_FOR_PULL_MS &&
      elapsedSinceLastSync >= RECONNECT_COOLDOWN_MS
    ) {
      void syncNow();
    }
  }, [
    isOnline,
    isAuthLoading,
    isAuthenticated,
    user,
    autoSync,
    isConfigured,
    syncNow,
    pushToCloud,
    clearScheduledPushes,
  ]);

  // 5. Envoi immédiat des éléments en outbox si l'utilisateur quitte l'onglet
  useEffect(() => {
    if (typeof document === 'undefined') return;

    const handleVisibilityChange = () => {
      if (
        document.visibilityState === 'hidden' &&
        hasPendingChangesRef.current &&
        autoSync &&
        isOnline &&
        isAuthenticated &&
        user &&
        isConfigured &&
        !syncingRef.current
      ) {
        void pushToCloud(false);
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [autoSync, isOnline, isAuthenticated, user, isConfigured, pushToCloud]);

  useEffect(() => {
    return () => {
      clearScheduledPushes();
    };
  }, [clearScheduledPushes]);

  return (
    <CloudSyncContext.Provider
      value={{
        status,
        statusMessage,
        error,
        lastSyncedAt,
        lastSyncMode,
        lastMergeResult,
        cloudMeta,
        isCheckingCloud,
        autoSync,
        realtimeStatus,
        hasPendingChanges,
        pendingOutboxCount,
        deviceId,
        isOnline,
        setAutoSync,
        checkCloudStatus,
        syncNow,
        pushToCloud,
        pullFromCloud,
        clearFeedback,
      }}
    >
      {children}
    </CloudSyncContext.Provider>
  );
};

export function useCloudSync(): CloudSyncContextValue {
  const ctx = useContext(CloudSyncContext);
  if (!ctx) {
    throw new Error('useCloudSync doit être utilisé dans un CloudSyncProvider.');
  }
  return ctx;
}
