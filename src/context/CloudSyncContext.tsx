import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from './AuthContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import type { MergeResult } from '../utils/mergeDatabases';
import {
  fetchCloudSnapshotMeta,
  getOrCreateDeviceId,
  pushLocalToCloud,
  restoreLocalFromCloud,
  syncBidirectionalWithCloud,
  type CloudSnapshotMeta,
} from '../services/cloudSyncService';
import {
  ensureLocalStoreIsolatedForUser,
  LAST_SYNC_KEY_PREFIX,
} from '../services/accountIsolation';

export type CloudSyncStatus = 'idle' | 'syncing' | 'success' | 'error';
export type CloudSyncMode = 'bidirectional' | 'push' | 'pull';

const AUTO_SYNC_KEY = 'offaccount_cloud_auto_sync';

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
  deviceId: string;
  isOnline: boolean;
  setAutoSync: (enabled: boolean) => void;
  checkCloudStatus: () => Promise<void>;
  syncNow: () => Promise<boolean>;
  pushToCloud: () => Promise<boolean>;
  pullFromCloud: () => Promise<boolean>;
  clearFeedback: () => void;
}

const CloudSyncContext = createContext<CloudSyncContextValue | null>(null);

export const CloudSyncProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, isAuthenticated, isConfigured, sessionVersion } = useAuth();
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

  const syncingRef = useRef<boolean>(false);
  const sessionVersionRef = useRef<number>(sessionVersion);
  const autoSyncedSessionRef = useRef<string | null>(null);
  const wasOfflineRef = useRef<boolean>(!isOnline);

  useEffect(() => {
    sessionVersionRef.current = sessionVersion;
    // Toute rotation de session (déconnexion, changement de compte, suppression) annule le verrou
    syncingRef.current = false;
  }, [sessionVersion]);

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

  const checkCloudStatus = useCallback(async () => {
    if (!user || !isConfigured || !isOnline) return;
    const expectedSession = sessionVersionRef.current;
    setIsCheckingCloud(true);
    try {
      const { meta, error: fetchError } = await fetchCloudSnapshotMeta(user.id);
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
  }, [user, isConfigured, isOnline]);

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

    const expectedSession = sessionVersionRef.current;
    syncingRef.current = true;
    setStatus('syncing');
    setError(null);
    setStatusMessage('Vérification de l’identité et synchronisation avec Zenbase…');

    try {
      // Vérification d'isolation stricte avant toute synchronisation ascendante
      await ensureLocalStoreIsolatedForUser(user.id);
      if (sessionVersionRef.current !== expectedSession) return false;

      const result = await syncBidirectionalWithCloud(user, deviceId);
      if (sessionVersionRef.current !== expectedSession) return false;

      if (result.error) {
        setStatus('error');
        setError(result.error);
        setStatusMessage('Échec de la synchronisation cloud.');
        return false;
      }

      const nowIso = result.meta?.syncedAt ?? new Date().toISOString();
      setCloudMeta(result.meta);
      setLastSyncedAt(nowIso);
      setLastSyncMode(result.restoredCleanly ? 'pull' : 'bidirectional');
      setLastMergeResult(result.mergeResult);
      writeLastSyncedAt(user.id, nowIso);
      setStatus('success');
      setStatusMessage(
        result.restoredCleanly
          ? 'Données de votre compte chargées proprement depuis le cloud Zenbase.'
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
      }
    }
  }, [user, isConfigured, isOnline, deviceId]);

  const pushToCloud = useCallback(async (): Promise<boolean> => {
    if (!user || !isConfigured || !isOnline) {
      setStatus('error');
      setError(!isOnline ? 'Connexion Internet requise.' : 'Connexion au compte Zenbase requise.');
      setStatusMessage('Envoi impossible.');
      return false;
    }
    if (syncingRef.current) return false;

    const expectedSession = sessionVersionRef.current;
    syncingRef.current = true;
    setStatus('syncing');
    setError(null);
    setStatusMessage('Envoi des données locales vers Zenbase…');

    try {
      const result = await pushLocalToCloud(user, deviceId);
      if (sessionVersionRef.current !== expectedSession) return false;

      if (result.error) {
        setStatus('error');
        setError(result.error);
        setStatusMessage('Échec de l’envoi vers le cloud.');
        return false;
      }

      const nowIso = result.meta?.syncedAt ?? new Date().toISOString();
      setCloudMeta(result.meta);
      setLastSyncedAt(nowIso);
      setLastSyncMode('push');
      setLastMergeResult(null);
      writeLastSyncedAt(user.id, nowIso);
      setStatus('success');
      setStatusMessage('Données locales envoyées vers le cloud Zenbase.');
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
      }
    }
  }, [user, isConfigured, isOnline, deviceId]);

  const pullFromCloud = useCallback(async (): Promise<boolean> => {
    if (!user || !isConfigured || !isOnline) {
      setStatus('error');
      setError(!isOnline ? 'Connexion Internet requise.' : 'Connexion au compte Zenbase requise.');
      setStatusMessage('Restauration impossible.');
      return false;
    }
    if (syncingRef.current) return false;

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
      setCloudMeta(result.meta);
      setLastSyncedAt(nowIso);
      setLastSyncMode('pull');
      setLastMergeResult(null);
      writeLastSyncedAt(user.id, nowIso);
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
      }
    }
  }, [user, isConfigured, isOnline]);

  // Réinitialiser intégralement l'état mémoire à la déconnexion ou au changement de session
  useEffect(() => {
    if (!isAuthenticated || !user) {
      syncingRef.current = false;
      setCloudMeta(null);
      setLastSyncedAt(null);
      setLastMergeResult(null);
      setLastSyncMode(null);
      setStatus('idle');
      setError(null);
      setIsCheckingCloud(false);
      setStatusMessage('Connectez-vous pour activer la synchronisation cloud.');
      autoSyncedSessionRef.current = null;
      return;
    }

    // Réinitialiser l'état d'un éventuel compte précédent avant le chargement du compte entrant
    setCloudMeta(null);
    setLastMergeResult(null);
    setLastSyncMode(null);
    setError(null);
    setLastSyncedAt(readLastSyncedAt(user.id));

    const sessionKey = `${user.id}:${sessionVersion}`;
    if (isOnline && isConfigured) {
      if (autoSync && autoSyncedSessionRef.current !== sessionKey) {
        autoSyncedSessionRef.current = sessionKey;
        void syncNow();
      } else {
        void checkCloudStatus();
      }
    }
  }, [isAuthenticated, user, sessionVersion, isOnline, isConfigured, autoSync, syncNow, checkCloudStatus]);

  // Synchronisation automatique au retour en ligne
  useEffect(() => {
    if (!isOnline) {
      wasOfflineRef.current = true;
      return;
    }

    if (wasOfflineRef.current && isAuthenticated && user && autoSync && isConfigured) {
      wasOfflineRef.current = false;
      void syncNow();
    } else {
      wasOfflineRef.current = false;
    }
  }, [isOnline, isAuthenticated, user, autoSync, isConfigured, syncNow]);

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
