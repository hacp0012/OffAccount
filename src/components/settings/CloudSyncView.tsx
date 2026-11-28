import React from 'react';
import { ArrowLeft } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { CloudSyncSettings } from './CloudSyncSettings';

export const CloudSyncView: React.FC = () => {
  const navigate = useNavigate();

  return (
    <div className="mx-auto max-w-3xl space-y-4 pb-20">
      <header className="flex items-start gap-3">
        <button
          type="button"
          onClick={() => navigate('/settings')}
          className="mt-0.5 hidden h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-white text-slate-600 shadow-xs transition hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 md:flex"
          aria-label="Retour aux paramètres"
        >
          <ArrowLeft className="h-4 w-4" />
        </button>
        <div>
          <h1 className="text-lg font-extrabold tracking-tight text-slate-900 dark:text-white sm:text-xl">
            Synchronisation Cloud
          </h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Gérez et suivez la synchronisation de vos données avec Zenbase.
          </p>
        </div>
      </header>

      <CloudSyncSettings />
    </div>
  );
};
