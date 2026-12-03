import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ZenbaseDocument, ZenbaseRealtimeStatus } from '@hacp0012/zenbase-sdk';
import { useAuth } from './AuthContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { zb } from '../lib/zenbase';
import type { MergeResult } from '../utils/mergeDatabases';
import {
  applyRealtimeSnapshotRecord,
  fetchCloudSnapshotMeta,
  getOrCreateDeviceId,
  pushLocalToCloud,
  readCachedCloudMeta,
  restoreLocalFromCloud,
  SYNC_COLLECTION,
  syncBidirectionalWithCloud,
  type CloudSnapshotMeta,
  type CloudSyncSnapshotDoc,
} from '../services/cloudSyncService';
import {
  ensureLocalStoreIsolatedForUser,
  LAST_SYNC_KEY_PREFIX,
} from '../services/accountIsolation';
import {
  readPersistedDirtyFlag,
  subscribeLocalDbChanges,
  writePersistedDirtyFlag,
} from '../services/localMutationTracker';

export type CloudSyncStatus = 'idle' | 'syncing' | 'success' | 'error';
export type CloudSyncMode = 'bidirectional' | 'push' | 'pull';

const AUTO_SYNC_KEY = 'offaccount_cloud_auto_sync';
const AUTO_PUSH_DEBOUNCE_MS = 6_000;
const AUTO_PUSH_MAX_WAIT_MS = 30_000;
const REALTIME_APPLY_DEBOUNCE_MS = 350;
const RECONNECT_COOLDOWN_MS = 15_000;
const MIN_OFFLINE_DURATION_FOR_PULL_MS = 10_000;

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
  cloudMeta: CloudSnapshotMeta | null;
  isCheckingCloud: boolean;
  autoSync: boolean;
  realtimeStatus: ZenbaseRealtimeStatus;
  hasPendingChanges: boolean;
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

  const [status, setStatus] = useState<CloudSyncStatus>('idle');
  const [statusMessage, setStatusMessage] = useState<string>('Prêt pour la synchronisation cloud.');
  const [error, setError] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [lastSyncMode, setLastSyncMode] = useState<CloudSyncMode | null>(null);
  const [lastMergeResult, setLastMergeResult] = useState<MergeResult | null>(null);
  const [cloudMeta, setCloudMeta] = useState<CloudSnapshotMeta | null>(null);
  const [isCheckingCloud, setIsCheckingCloud] = useState<boolean>(false);
  const [autoSync, setAutoSyncState] = useState<boolean>(() => readAutoSyncPreference());
  const [realtimeStatus, setRealtimeStatus] = useState<ZenbaseRealtimeStatus>('disconnected');
  const [hasPendingChanges, setHasPendingChanges] = useState<boolean>(false);

  const syncingRef = useRef<boolean>(false);
  const sessionVersionRef = useRef<number>(sessionVersion);
  const initializedSessionRef = useRef<string | null>(null);
  const offlineSinceRef = useRef<number | null>(isOnline ? null : Date.now());
  const lastAutoSyncAtRef = useRef<number>(0);
  const hasPendingChangesRef = useRef<boolean>(false);

  // Timers de debounce / batching pour les écritures locales et événements Realtime
  const debouncePushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const maxWaitPushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const realtimeApplyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRealtimeRecordRef = useRef<ZenbaseDocument<CloudSyncSnapshotDoc> | null>(null);
  const flushAfterSyncRef = useRef<boolean>(false);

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

  const clearScheduledRealtimeApply = useCallback(() => {
    if (realtimeApplyTimerRef.current) {
      clearTimeout(realtimeApplyTimerRef.current);
      realtimeApplyTimerRef.current = null;
    }
    pendingRealtimeRecordRef.current = null;
  }, []);

  const updatePendingChanges = useCallback((userId: string | undefined, dirty: boolean) => {
    hasPendingChangesRef.current = dirty;
    setHasPendingChanges(dirty);
    if (userId) {
      writePersistedDirtyFlag(userId, dirty);
    }
  }, []);

  useEffect(() => {
    sessionVersionRef.current = sessionVersion;
    // Toute rotation de session (déconnexion, changement de compte, suppression) annule le verrou et les timers
    syncingRef.current = false;
    flushAfterSyncRef.current = false;
    clearScheduledPushes();
    clearScheduledRealtimeApply();
  }, [sessionVersion, clearScheduledPushes, clearScheduledRealtimeApply]);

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
      if (!user || !isConfigured || !isOnline) return;
      const expectedSession = sessionVersionRef.current;
      setIsCheckingCloud(true);
      try {
        const { meta, error: fetchError } = await fetchCloudSnapshotMeta(user.id, { force });
        if (sessionVersionRef.current !== expectedSession) return;
        if (fetchError) {
          setError(fetchError);
        } else {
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
    [user, isConfigured, isOnline],
  );

  // Déclarée en ref pour pouvoir enchaîner un événement Realtime ou un push en attente juste après un sync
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
    setStatusMessage('Vérification de l’identité et synchronisation avec Zenbase…');

    try {
      // Vérification d'isolation stricte avant toute synchronisation ascendante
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
      updatePendingChanges(user.id, false);
      setStatus('success');
      setStatusMessage(
        result.restoredCleanly
          ? 'Données de votre compte chargées proprement depuis le cloud Zenbase.'
          : result.skippedUpload
            ? result.mergeResult &&
              (result.mergeResult.added > 0 ||
                result.mergeResult.updated > 0 ||
                result.mergeResult.deleted > 0)
              ? 'Modifications cloud appliquées localement (aucun renvoi nécessaire).'
              : 'Données déjà à jour avec le cloud Zenbase.'
            : result.hadRemote
              ? 'Données locales et cloud fusionnées avec succès.'
              : 'Première sauvegarde cloud créée avec succès.',
      );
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
  }, [user, isConfigured, isOnline, deviceId, clearScheduledPushes, updatePendingChanges]);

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
      setStatusMessage('Envoi des modifications locales vers Zenbase…');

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
        updatePendingChanges(user.id, false);
        setStatus('success');
        setStatusMessage(
          result.skipped
            ? 'Aucune nouvelle modification à envoyer (déjà à jour).'
            : 'Données locales envoyées vers le cloud Zenbase.',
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
    [user, isConfigured, isOnline, deviceId, clearScheduledPushes, updatePendingChanges],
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
    setStatusMessage('Restauration des données depuis Zenbase…');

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
      updatePendingChanges(user.id, false);
      setStatus('success');
      setStatusMessage('Base locale restaurée depuis votre sauvegarde cloud Zenbase.');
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
  }, [user, isConfigured, isOnline, clearScheduledPushes, updatePendingChanges]);

  const applyPendingRealtimeRecord = useCallback(async () => {
    const record = pendingRealtimeRecordRef.current;
    if (!record || !user || !isConfigured || !isOnline) return;
    if (syncingRef.current) return;

    pendingRealtimeRecordRef.current = null;
    const expectedSession = sessionVersionRef.current;
    syncingRef.current = true;

    try {
      const result = await applyRealtimeSnapshotRecord(user, deviceId, record);
      if (sessionVersionRef.current !== expectedSession) return;

      if (result.meta) {
        setCloudMeta(result.meta);
      }

      if (result.error) {
        setError(result.error);
        return;
      }

      if (result.applied) {
        const nowIso = result.meta?.syncedAt ?? new Date().toISOString();
        lastAutoSyncAtRef.current = Date.now();
        setLastSyncedAt(nowIso);
        setLastSyncMode(result.restoredCleanly ? 'pull' : 'bidirectional');
        setLastMergeResult(result.mergeResult);
        writeLastSyncedAt(user.id, nowIso);
        updatePendingChanges(user.id, false);
        setStatus('success');
        setStatusMessage('Mise à jour temps réel reçue depuis un autre appareil.');
      }
    } catch {
      // Ne pas afficher d'erreur bloquante sur un événement temps réel ponctuel
    } finally {
      if (sessionVersionRef.current === expectedSession) {
        syncingRef.current = false;
        processDeferredWorkRef.current();
      }
    }
  }, [user, isConfigured, isOnline, deviceId, updatePendingChanges]);

  const scheduleDebouncedPush = useCallback(() => {
    if (!isAuthenticated || !user || !autoSync || !isOnline || !isConfigured) return;

    if (debouncePushTimerRef.current) {
      clearTimeout(debouncePushTimerRef.current);
    }

    const triggerFlush = () => {
      clearScheduledPushes();
      if (!hasPendingChangesRef.current) return;
      void pushToCloud(false);
    };

    debouncePushTimerRef.current = setTimeout(triggerFlush, AUTO_PUSH_DEBOUNCE_MS);

    if (!maxWaitPushTimerRef.current) {
      maxWaitPushTimerRef.current = setTimeout(triggerFlush, AUTO_PUSH_MAX_WAIT_MS);
    }
  }, [isAuthenticated, user, autoSync, isOnline, isConfigured, clearScheduledPushes, pushToCloud]);

  useEffect(() => {
    processDeferredWorkRef.current = () => {
      if (pendingRealtimeRecordRef.current) {
        void applyPendingRealtimeRecord();
        return;
      }
      if (flushAfterSyncRef.current && hasPendingChangesRef.current) {
        flushAfterSyncRef.current = false;
        scheduleDebouncedPush();
      }
    };
  }, [applyPendingRealtimeRecord, scheduleDebouncedPush]);

  // 1. Écoute des mutations locales Dexie -> dirty flag + regroupement (debounce/batching)
  useEffect(() => {
    if (!isAuthenticated || !user) return;

    const unsubscribe = subscribeLocalDbChanges(() => {
      updatePendingChanges(user.id, true);
      if (autoSync && isOnline && isConfigured) {
        scheduleDebouncedPush();
      }
    });

    return () => {
      unsubscribe();
    };
  }, [isAuthenticated, user, autoSync, isOnline, isConfigured, updatePendingChanges, scheduleDebouncedPush]);

  // 2. Initialisation de session (attend la fin du bootstrap Auth -> 0 double synchronisation)
  useEffect(() => {
    if (isAuthLoading) return;

    if (!isAuthenticated || !user) {
      syncingRef.current = false;
      clearScheduledPushes();
      clearScheduledRealtimeApply();
      setCloudMeta(null);
      setLastSyncedAt(null);
      setLastMergeResult(null);
      setLastSyncMode(null);
      setStatus('idle');
      setError(null);
      setIsCheckingCloud(false);
      setRealtimeStatus('disconnected');
      updatePendingChanges(undefined, false);
      setStatusMessage('Connectez-vous pour activer la synchronisation cloud.');
      initializedSessionRef.current = null;
      return;
    }

    const sessionKey = `${user.id}:${sessionVersion}`;
    if (initializedSessionRef.current === sessionKey) {
      return;
    }

    // Hydratation immédiate depuis le cache local (0 appel serveur)
    const cachedMeta = readCachedCloudMeta(user.id);
    const persistedDirty = readPersistedDirtyFlag(user.id);
    setCloudMeta(cachedMeta);
    setLastMergeResult(null);
    setLastSyncMode(null);
    setError(null);
    setLastSyncedAt(readLastSyncedAt(user.id) ?? cachedMeta?.syncedAt ?? null);
    updatePendingChanges(user.id, persistedDirty);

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
    clearScheduledRealtimeApply,
    updatePendingChanges,
  ]);

  // 3. Abonnement Realtime SDK v1.5.0 (WebSocket multiplexé, 0 polling HTTP)
  useEffect(() => {
    if (isAuthLoading || !zb || !isAuthenticated || !user || !isConfigured || !isOnline || !autoSync) {
      if (zb && (!isAuthenticated || !isOnline || !autoSync)) {
        zb.realtime.disconnect();
      }
      setRealtimeStatus('disconnected');
      clearScheduledRealtimeApply();
      return;
    }

    let cancelled = false;
    let unsubscribeDb: (() => void) | null = null;
    const unsubscribeStatus = zb.realtime.onStatusChange((nextStatus) => {
      if (!cancelled) {
        setRealtimeStatus(nextStatus);
      }
    });

    setRealtimeStatus(zb.realtime.getStatus());

    void zb
      .collection<CloudSyncSnapshotDoc>(SYNC_COLLECTION)
      .where('user_id', '==', user.id)
      .subscribe(
        (event) => {
          if (cancelled) return;
          if (event.event !== 'record.created' && event.event !== 'record.updated') return;
          if (!event.record || event.record.device_id === deviceId) return;

          pendingRealtimeRecordRef.current = event.record;
          if (realtimeApplyTimerRef.current) {
            clearTimeout(realtimeApplyTimerRef.current);
          }
          realtimeApplyTimerRef.current = setTimeout(() => {
            realtimeApplyTimerRef.current = null;
            void applyPendingRealtimeRecord();
          }, REALTIME_APPLY_DEBOUNCE_MS);
        },
        { events: ['record.created', 'record.updated'] },
      )
      .then((unsub) => {
        if (cancelled) {
          unsub();
        } else {
          unsubscribeDb = unsub;
        }
      })
      .catch(() => {
        // Repli silencieux si Realtime est désactivé ou indisponible côté serveur
        if (!cancelled) {
          setRealtimeStatus('error');
        }
      });

    return () => {
      cancelled = true;
      unsubscribeStatus();
      clearScheduledRealtimeApply();
      if (unsubscribeDb) {
        unsubscribeDb();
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
    applyPendingRealtimeRecord,
    clearScheduledRealtimeApply,
  ]);

  // 4. Synchronisation intelligente au retour en ligne (avec cooldown anti-rebond)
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

    // Aucun changement local : éviter un appel serveur sur une micro-coupure réseau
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

  // 5. Envoi immédiat des modifications locales en attente si l'utilisateur quitte l'onglet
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

  // Nettoyage des timers au démontage
  useEffect(() => {
    return () => {
      clearScheduledPushes();
      clearScheduledRealtimeApply();
    };
  }, [clearScheduledPushes, clearScheduledRealtimeApply]);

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
