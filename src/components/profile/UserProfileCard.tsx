import React from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ChevronRight,
  Cloud,
  CloudOff,
  Loader2,
  User as UserIcon,
  CheckCircle2,
  AlertTriangle,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useCloudSync } from '../../context/CloudSyncContext';
import { formatDateTime } from '../../utils/formatters';

interface UserProfileCardProps {
  variant?: 'compact' | 'full';
}

function getInitials(name: string, email?: string | null): string {
  const source = name.trim() || email?.trim() || 'OA';
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export const UserProfileCard: React.FC<UserProfileCardProps> = ({ variant = 'compact' }) => {
  const navigate = useNavigate();
  const { user, displayName, isAuthenticated, isLoading } = useAuth();
  const { status, lastSyncedAt, isOnline } = useCloudSync();

  const initials = getInitials(displayName, user?.email);

  const renderSyncBadge = () => {
    if (!isAuthenticated) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300">
          <CloudOff className="h-3 w-3 text-slate-400" />
          Mode local
        </span>
      );
    }

    if (status === 'syncing') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">
          <Loader2 className="h-3 w-3 animate-spin" />
          Sync…
        </span>
      );
    }

    if (!isOnline) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">
          <CloudOff className="h-3 w-3" />
          Hors ligne
        </span>
      );
    }

    if (status === 'error') {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-rose-50 px-2 py-0.5 text-[10px] font-semibold text-rose-700 dark:bg-rose-950/60 dark:text-rose-300">
          <AlertTriangle className="h-3 w-3" />
          Erreur sync
        </span>
      );
    }

    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
        {lastSyncedAt ? <CheckCircle2 className="h-3 w-3" /> : <Cloud className="h-3 w-3" />}
        {lastSyncedAt ? `Sync ${formatDateTime(lastSyncedAt)}` : 'Connecté'}
      </span>
    );
  };

  if (variant === 'compact') {
    return (
      <div className="flex items-center justify-between gap-2.5 rounded-2xl border border-slate-200/80 bg-white px-3 py-2.5 shadow-xs dark:border-slate-800 dark:bg-slate-900 sm:rounded-3xl sm:px-4 sm:py-3">
        <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
          <div className="relative shrink-0">
            <div
              className={`flex h-9 w-9 items-center justify-center rounded-xl text-xs font-extrabold sm:h-10 sm:w-10 ${
                isAuthenticated
                  ? 'bg-emerald-600 text-white shadow-xs dark:bg-emerald-500'
                  : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              {isAuthenticated ? initials : <UserIcon className="h-4 w-4 sm:h-5 sm:w-5" />}
            </div>
            <span
              aria-hidden="true"
              className={`absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-white dark:border-slate-900 ${
                !isAuthenticated
                  ? 'bg-slate-300 dark:bg-slate-600'
                  : status === 'syncing'
                    ? 'bg-indigo-500 animate-pulse'
                    : isOnline
                      ? 'bg-emerald-500'
                      : 'bg-amber-500'
              }`}
            />
          </div>

          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-xs font-bold text-slate-900 dark:text-white sm:text-sm">
                {isLoading ? 'Chargement du profil…' : displayName}
              </span>
              {renderSyncBadge()}
            </div>
            <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
              {isAuthenticated && user
                ? user.email
                : 'Connectez-vous pour synchroniser vos données sur Zenbase'}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => navigate('/profile')}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-xl border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-[11px] font-bold text-emerald-800 transition hover:bg-emerald-100 active:scale-95 dark:border-emerald-800/80 dark:bg-emerald-950/50 dark:text-emerald-300 dark:hover:bg-emerald-900/60 sm:px-3 sm:py-2 sm:text-xs"
        >
          <span>Voir mon profil</span>
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900 sm:rounded-3xl sm:p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-center gap-3">
          <div className="relative shrink-0">
            <div
              className={`flex h-12 w-12 items-center justify-center rounded-2xl text-sm font-black ${
                isAuthenticated
                  ? 'bg-emerald-600 text-white shadow-sm dark:bg-emerald-500'
                  : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
              }`}
            >
              {isAuthenticated ? initials : <UserIcon className="h-5 w-5" />}
            </div>
            <span
              aria-hidden="true"
              className={`absolute -bottom-0.5 -right-0.5 h-3.5 w-3.5 rounded-full border-2 border-white dark:border-slate-900 ${
                !isAuthenticated
                  ? 'bg-slate-300 dark:bg-slate-600'
                  : status === 'syncing'
                    ? 'bg-indigo-500 animate-pulse'
                    : isOnline
                      ? 'bg-emerald-500'
                      : 'bg-amber-500'
              }`}
            />
          </div>

          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-sm font-extrabold text-slate-900 dark:text-white sm:text-base">
                {displayName}
              </h2>
              {renderSyncBadge()}
            </div>
            <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
              {isAuthenticated && user
                ? user.email
                : 'Compte local — connectez-vous pour activer la sauvegarde cloud Zenbase.'}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => navigate('/profile')}
          className="inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-emerald-700 px-4 py-2.5 text-xs font-bold text-white shadow-xs transition hover:bg-emerald-800 active:scale-95 dark:bg-emerald-600 dark:hover:bg-emerald-700"
        >
          <span>Voir mon profil</span>
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
};
