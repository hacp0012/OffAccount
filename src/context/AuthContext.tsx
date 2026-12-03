import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import type { ZenbaseUser } from '@hacp0012/zenbase-sdk';
import { db } from '../db/database';
import { ZENBASE_CONFIG, zb } from '../lib/zenbase';
import {
  clearSyncServiceCaches,
  deleteUserCloudAccountAndData,
  fetchCloudProfile,
  isAccountMarkedDeleted,
  upsertCloudProfile,
} from '../services/cloudSyncService';
import {
  ensureLocalStoreIsolatedForUser,
  purgeAllLocalAccountData,
  TOKEN_STORAGE_KEY,
  USER_STORAGE_KEY,
} from '../services/accountIsolation';
import {
  runWithoutDirtyTracking,
  SESSION_VERIFIED_KEY_PREFIX,
} from '../services/localMutationTracker';

const DEFAULT_LOCAL_NAMES = new Set(['Utilisateur OffAccount', 'Utilisateur OffMoney', '']);
const SESSION_VERIFY_TTL_MS = 5 * 60_000;

function wasSessionRecentlyVerified(userId: string): boolean {
  try {
    const raw = sessionStorage.getItem(`${SESSION_VERIFIED_KEY_PREFIX}${userId}`);
    if (!raw) return false;
    const verifiedAt = Number(raw);
    return Number.isFinite(verifiedAt) && Date.now() - verifiedAt < SESSION_VERIFY_TTL_MS;
  } catch {
    return false;
  }
}

function markSessionVerified(userId: string): void {
  try {
    sessionStorage.setItem(`${SESSION_VERIFIED_KEY_PREFIX}${userId}`, String(Date.now()));
  } catch {
    // Ignore sessionStorage errors
  }
}

function readStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function readStoredUser(): ZenbaseUser | null {
  try {
    const raw = localStorage.getItem(USER_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ZenbaseUser;
    if (parsed && typeof parsed.id === 'string' && typeof parsed.email === 'string') {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function persistSession(token: string | null, user: ZenbaseUser | null) {
  try {
    if (token) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }

    if (user) {
      localStorage.setItem(USER_STORAGE_KEY, JSON.stringify(user));
    } else {
      localStorage.removeItem(USER_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota / private mode failures
  }
}

async function saveLocalUserName(name: string): Promise<void> {
  const trimmed = name.trim();
  const existing = await db.settings.get('default_config');
  await db.settings.put({
    ...existing,
    id: 'default_config',
    defaultCurrency: existing?.defaultCurrency ?? 'FRw',
    userName: trimmed || 'Utilisateur OffAccount',
  });
}

function deriveNameFromEmail(email: string): string {
  const localPart = email.split('@')[0]?.trim();
  if (!localPart) return 'Utilisateur OffAccount';
  return localPart
    .replace(/[._-]+/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function isAuthInvalidError(error: string): boolean {
  const lowered = error.toLowerCase();
  return (
    lowered.includes('401') ||
    lowered.includes('unauthenticated') ||
    lowered.includes('unauthorized') ||
    lowered.includes('token invalide') ||
    lowered.includes('invalid token') ||
    lowered.includes('session expir')
  );
}

interface AuthContextValue {
  user: ZenbaseUser | null;
  displayName: string;
  isAuthenticated: boolean;
  isLoading: boolean;
  isConfigured: boolean;
  zenbaseUrl: string;
  sessionVersion: number;
  signIn: (email: string, password: string) => Promise<{ error: string | null }>;
  signUp: (email: string, password: string, displayName?: string) => Promise<{ error: string | null }>;
  sendOtp: (email: string) => Promise<{ expiresAt: string | null; error: string | null }>;
  verifyOtp: (email: string, code: string) => Promise<{ error: string | null }>;
  updatePassword: (currentPassword: string | null, newPassword: string) => Promise<{ error: string | null }>;
  updateDisplayName: (name: string) => Promise<{ error: string | null }>;
  signOut: () => Promise<{ error: string | null }>;
  deleteAccount: () => Promise<{ error: string | null }>;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const settings = useLiveQuery(() => db.settings.get('default_config'));
  const [user, setUser] = useState<ZenbaseUser | null>(() => readStoredUser());
  const [cloudDisplayName, setCloudDisplayName] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [sessionVersion, setSessionVersion] = useState<number>(0);

  const activeUserIdRef = useRef<string | null>(user?.id ?? null);
  useEffect(() => {
    activeUserIdRef.current = user?.id ?? null;
  }, [user]);

  const bumpSessionVersion = useCallback(() => {
    setSessionVersion((v) => v + 1);
  }, []);

  const syncProfileFromCloud = useCallback(async (activeUser: ZenbaseUser) => {
    if (!zb) return;
    const { profile } = await fetchCloudProfile(activeUser.id);
    if (activeUserIdRef.current !== activeUser.id) return;
    if (profile?.display_name?.trim()) {
      const remoteName = profile.display_name.trim();
      setCloudDisplayName(remoteName);
      const localConfig = await db.settings.get('default_config');
      if (!localConfig?.userName || DEFAULT_LOCAL_NAMES.has(localConfig.userName.trim())) {
        await runWithoutDirtyTracking(() => saveLocalUserName(remoteName));
      }
    }
  }, []);

  /**
   * Finalise une authentification entrante en vérifiant :
   * 1) que le compte n'a pas été supprimé ;
   * 2) que le stockage local est strictement isolé pour `incomingUser.id`
   *    (purge automatique si des données résiduelles d'un autre compte sont détectées).
   * Ce n'est qu'après ces contrôles que `user` est exposé au reste de l'application.
   */
  const activateAuthenticatedUser = useCallback(
    async (
      incomingUser: ZenbaseUser,
      token: string,
      options: { forceDeletedCheck?: boolean; forceBumpSession?: boolean } = {},
    ): Promise<{ error: string | null }> => {
      const forceDeletedCheck = options.forceDeletedCheck ?? true;
      const forceBumpSession = options.forceBumpSession ?? true;
      const isAccountSwitch = activeUserIdRef.current !== incomingUser.id;

      if (zb) {
        const deleted = await isAccountMarkedDeleted(incomingUser.id, {
          force: forceDeletedCheck,
        });
        if (deleted) {
          zb.realtime.disconnect();
          clearSyncServiceCaches(incomingUser.id);
          await zb.auth.signOut();
          persistSession(null, null);
          return { error: 'Ce compte a été supprimé définitivement et n’est plus accessible.' };
        }
      }

      await ensureLocalStoreIsolatedForUser(incomingUser.id);

      activeUserIdRef.current = incomingUser.id;
      persistSession(token, incomingUser);
      markSessionVerified(incomingUser.id);

      if (isAccountSwitch) {
        setCloudDisplayName(null);
      }
      // Ne pas incrémenter `sessionVersion` lors d'un simple rafraîchissement du même utilisateur
      // afin d'éviter un double cycle de synchronisation au démarrage.
      if (forceBumpSession || isAccountSwitch) {
        bumpSessionVersion();
      }
      setUser((prev) =>
        prev &&
        prev.id === incomingUser.id &&
        prev.email === incomingUser.email &&
        prev.auth_method === incomingUser.auth_method &&
        prev.updated_at === incomingUser.updated_at
          ? prev
          : incomingUser,
      );

      return { error: null };
    },
    [bumpSessionVersion],
  );

  const refreshUser = useCallback(async () => {
    if (!zb || !zb.auth.isAuthenticated()) return;
    const { data, error } = await zb.auth.getUser();
    if (data?.user) {
      if (await isAccountMarkedDeleted(data.user.id)) {
        bumpSessionVersion();
        zb.realtime.disconnect();
        clearSyncServiceCaches(data.user.id);
        await zb.auth.signOut();
        await purgeAllLocalAccountData();
        setUser(null);
        setCloudDisplayName(null);
        return;
      }
      markSessionVerified(data.user.id);
      setUser(data.user);
      persistSession(zb.auth.getToken(), data.user);
      await syncProfileFromCloud(data.user);
      return;
    }

    if (error && isAuthInvalidError(error)) {
      bumpSessionVersion();
      zb.realtime.disconnect();
      clearSyncServiceCaches();
      zb.auth.clearSession();
      setUser(null);
      setCloudDisplayName(null);
      persistSession(null, null);
    }
  }, [bumpSessionVersion, syncProfileFromCloud]);

  useEffect(() => {
    let active = true;

    const bootstrapSession = async () => {
      if (!zb) {
        if (active) setIsLoading(false);
        return;
      }

      const storedToken = readStoredToken();
      const storedUser = readStoredUser();

      if (storedToken) {
        zb.auth.setToken(storedToken);

        const isOnlineNow = typeof navigator === 'undefined' || navigator.onLine;

        // Si la session a déjà été vérifiée récemment dans cet onglet, éviter un aller-retour
        // `GET /auth/user` + `deleted_accounts` redondant au simple rechargement de page.
        if (storedUser && wasSessionRecentlyVerified(storedUser.id)) {
          await ensureLocalStoreIsolatedForUser(storedUser.id);
          if (!active) return;
          activeUserIdRef.current = storedUser.id;
          setUser((prev) => (prev?.id === storedUser.id ? prev : storedUser));
          if (isOnlineNow) {
            void syncProfileFromCloud(storedUser);
          }
        } else if (isOnlineNow) {
          const { data, error } = await zb.auth.getUser();
          if (!active) return;

          if (data?.user) {
            const activation = await activateAuthenticatedUser(data.user, storedToken, {
              forceDeletedCheck: false,
              forceBumpSession: false,
            });
            if (!active) return;
            if (activation.error) {
              setUser(null);
              setCloudDisplayName(null);
            } else {
              void syncProfileFromCloud(data.user);
            }
          } else if (error && isAuthInvalidError(error)) {
            zb.realtime.disconnect();
            clearSyncServiceCaches();
            zb.auth.clearSession();
            setUser(null);
            setCloudDisplayName(null);
            persistSession(null, null);
          } else if (storedUser) {
            await ensureLocalStoreIsolatedForUser(storedUser.id);
            if (active) setUser(storedUser);
          }
        } else if (storedUser) {
          await ensureLocalStoreIsolatedForUser(storedUser.id);
          if (active) setUser(storedUser);
        }
      } else if (storedUser) {
        persistSession(null, null);
        if (active) setUser(null);
      }

      if (active) setIsLoading(false);
    };

    void bootstrapSession();

    if (!zb) return;
    const unsubscribe = zb.auth.onAuthStateChange((event, session) => {
      if (!active) return;
      if (event === 'SIGNED_OUT') {
        activeUserIdRef.current = null;
        setUser(null);
        setCloudDisplayName(null);
        persistSession(null, null);
        return;
      }
      // Ne pas activer un nouvel utilisateur ici avant l'isolation locale (gérée par signIn/signUp/verifyOtp).
      if (event === 'USER_UPDATED' && session.user && session.user.id === activeUserIdRef.current) {
        setUser(session.user);
        persistSession(session.token, session.user);
      }
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [activateAuthenticatedUser, syncProfileFromCloud]);

  const signIn = useCallback(
    async (email: string, password: string): Promise<{ error: string | null }> => {
      if (!zb) {
        return {
          error: 'Zenbase n’est pas configuré. Vérifiez VITE_ZENBASE_URL et VITE_ZENBASE_API_KEY dans .env.',
        };
      }
      const session = await zb.auth.signInWithPassword(email.trim(), password);
      if (session.error || !session.user || !session.token) {
        return { error: session.error ?? 'Identifiants invalides ou serveur indisponible.' };
      }

      const activation = await activateAuthenticatedUser(session.user, session.token);
      if (activation.error) {
        return { error: activation.error };
      }

      void syncProfileFromCloud(session.user);
      return { error: null };
    },
    [activateAuthenticatedUser, syncProfileFromCloud],
  );

  const signUp = useCallback(
    async (email: string, password: string, name?: string): Promise<{ error: string | null }> => {
      if (!zb) {
        return {
          error: 'Zenbase n’est pas configuré. Vérifiez VITE_ZENBASE_URL et VITE_ZENBASE_API_KEY dans .env.',
        };
      }
      const cleanEmail = email.trim();
      const session = await zb.auth.signUp(cleanEmail, password);
      if (session.error || !session.user || !session.token) {
        return { error: session.error ?? 'Impossible de créer le compte.' };
      }

      const activation = await activateAuthenticatedUser(session.user, session.token);
      if (activation.error) {
        return { error: activation.error };
      }

      const finalName = name?.trim() || deriveNameFromEmail(cleanEmail);
      setCloudDisplayName(finalName);
      await saveLocalUserName(finalName);

      const localConfig = await db.settings.get('default_config');
      void upsertCloudProfile(session.user, {
        display_name: finalName,
        default_currency: localConfig?.defaultCurrency ?? 'FRw',
      });

      return { error: null };
    },
    [activateAuthenticatedUser],
  );

  const sendOtp = useCallback(
    async (email: string): Promise<{ expiresAt: string | null; error: string | null }> => {
      if (!zb) {
        return {
          expiresAt: null,
          error: 'Zenbase n’est pas configuré. Vérifiez VITE_ZENBASE_URL et VITE_ZENBASE_API_KEY dans .env.',
        };
      }
      const result = await zb.auth.sendOtp(email.trim());
      if (result.error) {
        return { expiresAt: null, error: result.error };
      }
      return { expiresAt: result.expires_at, error: null };
    },
    [],
  );

  const verifyOtp = useCallback(
    async (email: string, code: string): Promise<{ error: string | null }> => {
      if (!zb) {
        return {
          error: 'Zenbase n’est pas configuré. Vérifiez VITE_ZENBASE_URL et VITE_ZENBASE_API_KEY dans .env.',
        };
      }
      const session = await zb.auth.verifyOtp(email.trim(), code.trim());
      if (session.error || !session.user || !session.token) {
        return { error: session.error ?? 'Code OTP invalide ou expiré.' };
      }

      const activation = await activateAuthenticatedUser(session.user, session.token);
      if (activation.error) {
        return { error: activation.error };
      }

      void syncProfileFromCloud(session.user);
      return { error: null };
    },
    [activateAuthenticatedUser, syncProfileFromCloud],
  );

  const updatePassword = useCallback(
    async (currentPassword: string | null, newPassword: string): Promise<{ error: string | null }> => {
      if (!zb || !user) {
        return { error: 'Vous devez être connecté pour modifier votre mot de passe.' };
      }
      const { error } = await zb.auth.updatePassword(currentPassword, newPassword);
      return { error };
    },
    [user],
  );

  const updateDisplayName = useCallback(
    async (name: string): Promise<{ error: string | null }> => {
      const trimmed = name.trim();
      if (!trimmed) {
        return { error: 'Le nom d’affichage ne peut pas être vide.' };
      }

      try {
        await saveLocalUserName(trimmed);
        setCloudDisplayName(trimmed);

        if (zb && user && (typeof navigator === 'undefined' || navigator.onLine)) {
          const localConfig = await db.settings.get('default_config');
          const { error } = await upsertCloudProfile(user, {
            display_name: trimmed,
            default_currency: localConfig?.defaultCurrency ?? 'FRw',
          });
          if (error) {
            return { error: `Nom enregistré localement, mais échec cloud : ${error}` };
          }
        }

        return { error: null };
      } catch (err) {
        return {
          error: err instanceof Error ? err.message : 'Impossible de mettre à jour le nom.',
        };
      }
    },
    [user],
  );

  const signOut = useCallback(async (): Promise<{ error: string | null }> => {
    // 1. Invalider immédiatement toute synchronisation et couper le canal Realtime
    bumpSessionVersion();
    activeUserIdRef.current = null;
    clearSyncServiceCaches();

    // 2. Révoquer le token côté serveur si en ligne
    let remoteError: string | null = null;
    if (zb) {
      zb.realtime.disconnect();
      if (typeof navigator === 'undefined' || navigator.onLine) {
        const { error } = await zb.auth.signOut();
        if (error) {
          remoteError = error;
        }
      } else {
        zb.auth.clearSession();
      }
    }

    // 3. Purger complètement le stockage local, les caches et les files d'attente
    await purgeAllLocalAccountData();

    // 4. Réinitialiser l'état en mémoire
    setUser(null);
    setCloudDisplayName(null);

    return { error: remoteError };
  }, [bumpSessionVersion]);

  const deleteAccount = useCallback(async (): Promise<{ error: string | null }> => {
    if (!zb || !user) {
      return { error: 'Vous devez être connecté pour supprimer votre compte.' };
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      return { error: 'Une connexion Internet est requise pour supprimer définitivement votre compte.' };
    }

    // Invalider toute synchro concurrente et couper le canal Realtime avant la suppression
    bumpSessionVersion();
    zb.realtime.disconnect();

    const { error, hardDeleted } = await deleteUserCloudAccountAndData(user);
    if (error) {
      return { error };
    }

    activeUserIdRef.current = null;
    clearSyncServiceCaches(user.id);

    if (hardDeleted) {
      zb.auth.clearSession();
    } else {
      await zb.auth.signOut();
    }

    // Purger totalement le stockage local et les caches de session
    await purgeAllLocalAccountData();

    setUser(null);
    setCloudDisplayName(null);
    return { error: null };
  }, [bumpSessionVersion, user]);

  const localUserName = settings?.userName?.trim();
  const displayName =
    (localUserName && !DEFAULT_LOCAL_NAMES.has(localUserName) ? localUserName : null) ||
    cloudDisplayName ||
    (user ? deriveNameFromEmail(user.email) : null) ||
    localUserName ||
    'Utilisateur OffAccount';

  return (
    <AuthContext.Provider
      value={{
        user,
        displayName,
        isAuthenticated: Boolean(user),
        isLoading,
        isConfigured: ZENBASE_CONFIG.isConfigured,
        zenbaseUrl: ZENBASE_CONFIG.url,
        sessionVersion,
        signIn,
        signUp,
        sendOtp,
        verifyOtp,
        updatePassword,
        updateDisplayName,
        signOut,
        deleteAccount,
        refreshUser,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth doit être utilisé dans un AuthProvider.');
  }
  return ctx;
}
