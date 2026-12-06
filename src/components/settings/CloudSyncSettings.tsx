import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Cloud,
  CloudDownload,
  CloudOff,
  CloudUpload,
  Loader2,
  LogIn,
  RefreshCw,
  User as UserIcon,
  WifiOff,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useCloudSync } from '../../context/CloudSyncContext';
import { formatDateTime } from '../../utils/formatters';
import { ConfirmModal } from '../ConfirmModal';

const MODE_LABELS = {
  bidirectional: 'Fusion bidirectionnelle',
  push: 'Envoi vers le cloud',
  pull: 'Restauration depuis le cloud',
} as const;

export const CloudSyncSettings: React.FC = () => {
  const navigate = useNavigate();
  const { user, displayName, isAuthenticated, isConfigured, zenbaseUrl } = useAuth();
  const {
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
  } = useCloudSync();

  const [showPushConfirm, setShowPushConfirm] = useState(false);
  const [showPullConfirm, setShowPullConfirm] = useState(false);

  const isSyncing = status === 'syncing';
  const canOperate = isAuthenticated && isConfigured && isOnline && !isSyncing;

  const hostLabel = (() => {
    if (!zenbaseUrl) return 'Non configuré';
    try {
      return new URL(zenbaseUrl).host;
    } catch {
      return zenbaseUrl;
    }
  })();

  const statusTone = (() => {
    if (status === 'syncing') {
      return {
        bg: 'bg-indigo-50 dark:bg-indigo-950/40',
        border: 'border-indigo-200 dark:border-indigo-800',
        text: 'text-indigo-800 dark:text-indigo-300',
        icon: <Loader2 className="h-4 w-4 animate-spin text-indigo-600 dark:text-indigo-400" />,
      };
    }
    if (status === 'error') {
      return {
        bg: 'bg-rose-50 dark:bg-rose-950/40',
        border: 'border-rose-200 dark:border-rose-800',
        text: 'text-rose-800 dark:text-rose-300',
        icon: <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400" />,
      };
    }
    if (status === 'success') {
      return {
        bg: 'bg-emerald-50 dark:bg-emerald-950/40',
        border: 'border-emerald-200 dark:border-emerald-800',
        text: 'text-emerald-800 dark:text-emerald-300',
        icon: <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />,
      };
    }
    if (!isOnline) {
      return {
        bg: 'bg-amber-50 dark:bg-amber-950/40',
        border: 'border-amber-200 dark:border-amber-800',
        text: 'text-amber-800 dark:text-amber-300',
        icon: <WifiOff className="h-4 w-4 text-amber-600 dark:text-amber-400" />,
      };
    }
    return {
      bg: 'bg-slate-50 dark:bg-slate-800/60',
      border: 'border-slate-200/80 dark:border-slate-700',
      text: 'text-slate-700 dark:text-slate-200',
      icon: <Cloud className="h-4 w-4 text-sky-600 dark:text-sky-400" />,
    };
  })();

  return (
    <section
      aria-labelledby="cloud-sync-heading"
      className="space-y-3 rounded-2xl border border-slate-200/80 bg-white p-3 shadow-xs dark:border-slate-800 dark:bg-slate-900 sm:rounded-3xl sm:p-4"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2.5 border-b border-slate-100 pb-2.5 dark:border-slate-800">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-sky-50 text-sky-700 dark:bg-sky-950/50 dark:text-sky-400 sm:h-9 sm:w-9">
            {isAuthenticated ? (
              <Cloud className="h-4 w-4 sm:h-5 sm:w-5" />
            ) : (
              <CloudOff className="h-4 w-4 sm:h-5 sm:w-5" />
            )}
          </div>
          <div>
            <h2 id="cloud-sync-heading" className="text-sm font-bold text-slate-900 dark:text-white sm:text-base">
              Synchronisation Cloud (Zenbase)
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 sm:text-xs">
              Synchronisez chaque table et chaque élément (ajouts, modifications et suppressions) entre tous vos appareils.
            </p>
          </div>
        </div>

        <span
          className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[10px] font-bold ${
            !isConfigured
              ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
              : !isAuthenticated
                ? 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                : !isOnline
                  ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                  : isSyncing
                    ? 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300'
                    : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
          }`}
        >
          {!isConfigured
            ? 'Non configuré'
            : !isAuthenticated
              ? 'Déconnecté'
              : !isOnline
                ? 'Hors ligne'
                : isSyncing
                  ? 'Sync…'
                  : 'Actif'}
        </span>
      </div>

      {/* Missing .env configuration */}
      {!isConfigured && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <p className="leading-relaxed">
            Configurez <code className="font-mono font-semibold">VITE_ZENBASE_URL</code> et{' '}
            <code className="font-mono font-semibold">VITE_ZENBASE_API_KEY</code> dans le fichier{' '}
            <code className="font-mono font-semibold">.env</code> pour activer le cloud Zenbase.
          </p>
        </div>
      )}

      {/* Not authenticated state */}
      {!isAuthenticated ? (
        <div className="flex flex-col gap-3 rounded-2xl border border-slate-200/80 bg-slate-50/70 p-3.5 dark:border-slate-800 dark:bg-slate-800/40 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-white text-slate-600 shadow-2xs dark:bg-slate-800 dark:text-slate-300">
              <UserIcon className="h-4 w-4" />
            </div>
            <div>
              <p className="text-xs font-bold text-slate-900 dark:text-white">
                Aucun compte Zenbase connecté
              </p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                Connectez-vous depuis votre profil pour sauvegarder vos comptes, dépenses, listes de courses, dettes et souhaits dans le cloud.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => navigate('/profile')}
            className="inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-emerald-700 px-3.5 py-2.5 text-xs font-bold text-white shadow-xs transition hover:bg-emerald-800 active:scale-95 dark:bg-emerald-600 dark:hover:bg-emerald-700"
          >
            <LogIn className="h-3.5 w-3.5" />
            <span>Se connecter</span>
          </button>
        </div>
      ) : (
        <>
          {/* Connected Account Row */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-slate-50 px-3 py-2.5 dark:bg-slate-800/50">
            <div className="min-w-0">
              <p className="truncate text-xs font-bold text-slate-900 dark:text-white">{displayName}</p>
              <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">{user?.email}</p>
            </div>
            <button
              type="button"
              onClick={() => navigate('/profile')}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-white px-2.5 py-1.5 text-[11px] font-bold text-emerald-700 shadow-2xs transition hover:bg-emerald-50 dark:bg-slate-900 dark:text-emerald-400 dark:hover:bg-slate-800"
            >
              <span>Voir mon profil</span>
              <ArrowRight className="h-3 w-3" />
            </button>
          </div>

          {/* Live Sync Status Indicator */}
          <div className={`flex items-start gap-2.5 rounded-xl border p-3 ${statusTone.bg} ${statusTone.border}`}>
            <div className="mt-0.5 shrink-0">{statusTone.icon}</div>
            <div className="min-w-0 flex-1">
              <p className={`text-xs font-bold ${statusTone.text}`}>{statusMessage}</p>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                <span>
                  Dernière synchro :{' '}
                  <strong className="text-slate-700 dark:text-slate-200">
                    {lastSyncedAt ? formatDateTime(lastSyncedAt) : 'Jamais'}
                  </strong>
                </span>
                {lastSyncMode && (
                  <span>· {MODE_LABELS[lastSyncMode]}</span>
                )}
                {realtimeStatus === 'connected' && autoSync && isOnline && (
                  <span className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-400">
                    · <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                    Temps réel actif
                  </span>
                )}
                {hasPendingChanges && (
                  <span className="font-semibold text-amber-700 dark:text-amber-400">
                    · {pendingOutboxCount} modification{pendingOutboxCount > 1 ? 's' : ''} en attente d’envoi
                  </span>
                )}
              </div>
              {error && (
                <p className="mt-1 break-words text-[11px] font-medium text-rose-700 dark:text-rose-300">
                  {error}
                </p>
              )}
            </div>
          </div>

          {/* Cloud Snapshot Overview */}
          <div className="rounded-xl border border-slate-200/70 bg-slate-50/50 p-3 dark:border-slate-800 dark:bg-slate-800/30">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="text-xs font-bold text-slate-800 dark:text-slate-200">
                  État des tables cloud Zenbase
                </p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  {cloudMeta
                    ? `Dernière synchronisation : ${formatDateTime(cloudMeta.syncedAt)}`
                    : 'Aucune donnée détectée dans vos tables cloud pour ce compte.'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void checkCloudStatus(true)}
                disabled={!isOnline || isCheckingCloud || !isConfigured || isSyncing}
                title="Actualiser l’état cloud"
                className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${isCheckingCloud ? 'animate-spin' : ''}`} />
              </button>
            </div>

            {cloudMeta && (
              <div className="mt-2.5 grid grid-cols-3 gap-1.5 text-center sm:grid-cols-5">
                <div className="rounded-lg bg-white p-2 dark:bg-slate-900">
                  <span className="block text-sm font-black tabular-nums text-slate-900 dark:text-white">
                    {cloudMeta.counts.accounts}
                  </span>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">Comptes</span>
                </div>
                <div className="rounded-lg bg-white p-2 dark:bg-slate-900">
                  <span className="block text-sm font-black tabular-nums text-slate-900 dark:text-white">
                    {cloudMeta.counts.transactions}
                  </span>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">Opérations</span>
                </div>
                <div className="rounded-lg bg-white p-2 dark:bg-slate-900">
                  <span className="block text-sm font-black tabular-nums text-slate-900 dark:text-white">
                    {cloudMeta.counts.shoppingLists}
                  </span>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">Courses</span>
                </div>
                <div className="rounded-lg bg-white p-2 dark:bg-slate-900">
                  <span className="block text-sm font-black tabular-nums text-slate-900 dark:text-white">
                    {cloudMeta.counts.debts}
                  </span>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">Dettes</span>
                </div>
                <div className="col-span-2 rounded-lg bg-white p-2 dark:bg-slate-900 sm:col-span-1">
                  <span className="block text-sm font-black tabular-nums text-slate-900 dark:text-white">
                    {cloudMeta.counts.wishlistItems}
                  </span>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">Souhaits</span>
                </div>
              </div>
            )}
          </div>

          {/* Sync Actions */}
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => void syncNow()}
              disabled={!canOperate}
              className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-emerald-700 px-4 py-3 text-xs font-bold text-white shadow-sm transition hover:bg-emerald-800 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-emerald-600 dark:hover:bg-emerald-700 sm:text-sm"
            >
              {isSyncing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}
              <span>
                {isSyncing ? 'Synchronisation en cours…' : 'Synchroniser maintenant (Fusion)'}
              </span>
            </button>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => setShowPushConfirm(true)}
                disabled={!canOperate}
                className="flex cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs font-bold text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <CloudUpload className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                <span>Envoyer vers le cloud</span>
              </button>
              <button
                type="button"
                onClick={() => setShowPullConfirm(true)}
                disabled={!canOperate || !cloudMeta}
                className="flex cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs font-bold text-slate-700 transition hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <CloudDownload className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>Restaurer depuis le cloud</span>
              </button>
            </div>
          </div>

          {/* Last Merge Summary */}
          {lastMergeResult && status === 'success' && lastSyncMode === 'bidirectional' && (
            <div className="rounded-xl border border-emerald-200/80 bg-emerald-50/70 p-3 dark:border-emerald-900/70 dark:bg-emerald-950/30">
              <p className="text-[11px] font-bold text-emerald-900 dark:text-emerald-200">
                Résultat de la dernière fusion locale
              </p>
              <div className="mt-2 grid grid-cols-3 gap-2 text-center">
                <div className="rounded-lg bg-white p-2 dark:bg-slate-900">
                  <span className="block text-base font-black tabular-nums text-emerald-700 dark:text-emerald-400">
                    +{lastMergeResult.added}
                  </span>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">Ajoutés</span>
                </div>
                <div className="rounded-lg bg-white p-2 dark:bg-slate-900">
                  <span className="block text-base font-black tabular-nums text-sky-600 dark:text-sky-400">
                    ~{lastMergeResult.updated}
                  </span>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">Mis à jour</span>
                </div>
                <div className="rounded-lg bg-white p-2 dark:bg-slate-900">
                  <span className="block text-base font-black tabular-nums text-slate-600 dark:text-slate-400">
                    -{lastMergeResult.deleted}
                  </span>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400">Supprimés</span>
                </div>
              </div>
            </div>
          )}

          {/* Auto-Sync Toggle */}
          <div className="flex items-center justify-between gap-3 border-t border-slate-100 pt-3 dark:border-slate-800">
            <div>
              <p className="text-xs font-bold text-slate-800 dark:text-slate-200">
                Synchronisation automatique
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Synchronisation temps réel par table (ajouts, éditions, suppressions) et envoi automatique des modifications hors-ligne.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoSync}
              aria-label="Activer la synchronisation automatique"
              onClick={() => setAutoSync(!autoSync)}
              className={`relative h-6 w-11 shrink-0 cursor-pointer rounded-full transition ${
                autoSync ? 'bg-emerald-600' : 'bg-slate-300 dark:bg-slate-700'
              }`}
            >
              <span
                className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition ${
                  autoSync ? 'left-[22px]' : 'left-0.5'
                }`}
              />
            </button>
          </div>
        </>
      )}

      {/* Technical metadata footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2 text-[10px] text-slate-400 dark:border-slate-800 dark:text-slate-500">
        <span>Instance : {hostLabel}</span>
        <span className="font-mono">Appareil : {deviceId.slice(0, 12)}</span>
      </div>

      {/* Confirmation modals */}
      <ConfirmModal
        isOpen={showPushConfirm}
        onClose={() => setShowPushConfirm(false)}
        onConfirm={async () => {
          setShowPushConfirm(false);
          await pushToCloud();
        }}
        title="Aligner les tables cloud sur cet appareil ?"
        message="Les tables cloud Zenbase seront alignées sur les données locales de cet appareil (les éléments absents localement seront supprimés du serveur)."
        confirmLabel="Envoyer vers le cloud"
        isDestructive={false}
      />

      <ConfirmModal
        isOpen={showPullConfirm}
        onClose={() => setShowPullConfirm(false)}
        onConfirm={async () => {
          setShowPullConfirm(false);
          await pullFromCloud();
        }}
        title="Restaurer depuis le cloud ?"
        message="Les données locales actuelles de cet appareil seront remplacées par le contenu actuel de vos tables cloud Zenbase."
        confirmLabel="Restaurer le cloud"
        isDestructive={true}
      />
    </section>
  );
};
