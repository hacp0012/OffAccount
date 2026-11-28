import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Cloud,
  CloudOff,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  LogIn,
  LogOut,
  Mail,
  RefreshCw,
  ShieldCheck,
  Trash2,
  User as UserIcon,
  UserPlus,
  WifiOff,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { useCloudSync } from '../../context/CloudSyncContext';
import { ConfirmModal } from '../ConfirmModal';
import { Modal } from '../Modal';
import { formatDate, formatDateTime } from '../../utils/formatters';

type AuthTab = 'login' | 'signup' | 'otp';

function getInitials(name: string, email?: string | null): string {
  const source = name.trim() || email?.trim() || 'OA';
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export const ProfileView: React.FC = () => {
  const navigate = useNavigate();
  const {
    user,
    displayName,
    isAuthenticated,
    isLoading,
    isConfigured,
    signIn,
    signUp,
    sendOtp,
    verifyOtp,
    updatePassword,
    updateDisplayName,
    signOut,
    deleteAccount,
  } = useAuth();
  const { status: syncStatus, lastSyncedAt, isOnline, syncNow } = useCloudSync();

  // Auth form states
  const [authTab, setAuthTab] = useState<AuthTab>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [signupName, setSignupName] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [otpSent, setOtpSent] = useState(false);
  const [otpCode, setOtpCode] = useState('');
  const [otpExpiresAt, setOtpExpiresAt] = useState<string | null>(null);
  const [isSubmittingAuth, setIsSubmittingAuth] = useState(false);

  // Profile edit states
  const [editedName, setEditedName] = useState(displayName);
  const [isSavingName, setIsSavingName] = useState(false);

  // Password update states
  const [showPasswordForm, setShowPasswordForm] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [isUpdatingPassword, setIsUpdatingPassword] = useState(false);

  // Logout & account deletion confirmations
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [showDeleteAccountModal, setShowDeleteAccountModal] = useState(false);
  const [deleteConfirmInput, setDeleteConfirmInput] = useState('');
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);

  // Feedback banner
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  useEffect(() => {
    setEditedName(displayName);
  }, [displayName]);

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);

    if (!email.trim() || !password) {
      setFeedback({ type: 'error', message: 'Veuillez renseigner votre adresse e-mail et votre mot de passe.' });
      return;
    }

    setIsSubmittingAuth(true);
    try {
      const { error } = await signIn(email, password);
      if (error) {
        setFeedback({ type: 'error', message: error });
      } else {
        setPassword('');
        setFeedback({ type: 'success', message: 'Connexion réussie ! Votre compte Zenbase est actif.' });
      }
    } finally {
      setIsSubmittingAuth(false);
    }
  };

  const handleSignUpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);

    if (!email.trim() || !password) {
      setFeedback({ type: 'error', message: 'Veuillez renseigner une adresse e-mail et un mot de passe.' });
      return;
    }
    if (password.length < 6) {
      setFeedback({ type: 'error', message: 'Le mot de passe doit contenir au moins 6 caractères.' });
      return;
    }
    if (password !== confirmPassword) {
      setFeedback({ type: 'error', message: 'Les mots de passe ne correspondent pas.' });
      return;
    }

    setIsSubmittingAuth(true);
    try {
      const { error } = await signUp(email, password, signupName);
      if (error) {
        setFeedback({ type: 'error', message: error });
      } else {
        setPassword('');
        setConfirmPassword('');
        setSignupName('');
        setFeedback({
          type: 'success',
          message: 'Compte créé et connecté avec succès ! Vos données peuvent maintenant être synchronisées.',
        });
      }
    } finally {
      setIsSubmittingAuth(false);
    }
  };

  const handleSendOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);

    if (!email.trim()) {
      setFeedback({ type: 'error', message: 'Veuillez saisir votre adresse e-mail.' });
      return;
    }

    setIsSubmittingAuth(true);
    try {
      const { expiresAt, error } = await sendOtp(email);
      if (error) {
        setFeedback({ type: 'error', message: error });
      } else {
        setOtpSent(true);
        setOtpExpiresAt(expiresAt);
        setFeedback({
          type: 'success',
          message: `Un code à 6 chiffres a été envoyé à ${email.trim()}.`,
        });
      }
    } finally {
      setIsSubmittingAuth(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);

    if (otpCode.trim().length < 6) {
      setFeedback({ type: 'error', message: 'Veuillez saisir le code OTP à 6 chiffres reçu par e-mail.' });
      return;
    }

    setIsSubmittingAuth(true);
    try {
      const { error } = await verifyOtp(email, otpCode);
      if (error) {
        setFeedback({ type: 'error', message: error });
      } else {
        setOtpCode('');
        setOtpSent(false);
        setFeedback({ type: 'success', message: 'Connexion OTP réussie !' });
      }
    } finally {
      setIsSubmittingAuth(false);
    }
  };

  const handleSaveName = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    setIsSavingName(true);
    try {
      const { error } = await updateDisplayName(editedName);
      if (error) {
        setFeedback({ type: 'error', message: error });
      } else {
        setFeedback({ type: 'success', message: 'Nom du profil mis à jour.' });
      }
    } finally {
      setIsSavingName(false);
    }
  };

  const handleUpdatePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);

    if (newPassword.length < 6) {
      setFeedback({ type: 'error', message: 'Le nouveau mot de passe doit contenir au moins 6 caractères.' });
      return;
    }
    if (newPassword !== confirmNewPassword) {
      setFeedback({ type: 'error', message: 'La confirmation du nouveau mot de passe ne correspond pas.' });
      return;
    }

    setIsUpdatingPassword(true);
    try {
      const { error } = await updatePassword(currentPassword || null, newPassword);
      if (error) {
        setFeedback({ type: 'error', message: error });
      } else {
        setCurrentPassword('');
        setNewPassword('');
        setConfirmNewPassword('');
        setShowPasswordForm(false);
        setFeedback({ type: 'success', message: 'Votre mot de passe a été modifié avec succès.' });
      }
    } finally {
      setIsUpdatingPassword(false);
    }
  };

  const handleConfirmLogout = async () => {
    setIsSigningOut(true);
    setFeedback(null);
    try {
      const { error } = await signOut();
      setShowLogoutConfirm(false);
      if (error) {
        setFeedback({
          type: 'success',
          message: `Session fermée et données locales purgées (${error}). Cet appareil est prêt pour un autre compte.`,
        });
      } else {
        setFeedback({
          type: 'success',
          message: 'Déconnexion réussie. Les données locales et le cache de session ont été purgés pour isoler ce compte.',
        });
      }
    } finally {
      setIsSigningOut(false);
    }
  };

  const handleConfirmDeleteAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (deleteConfirmInput.trim().toUpperCase() !== 'SUPPRIMER') return;

    setIsDeletingAccount(true);
    setFeedback(null);
    try {
      const { error } = await deleteAccount();
      if (error) {
        setFeedback({ type: 'error', message: error });
      } else {
        setShowDeleteAccountModal(false);
        setDeleteConfirmInput('');
        setFeedback({
          type: 'success',
          message: 'Votre compte, vos sauvegardes cloud et vos données locales ont été supprimés définitivement.',
        });
      }
    } finally {
      setIsDeletingAccount(false);
    }
  };

  const initials = getInitials(displayName, user?.email);

  return (
    <div className="mx-auto max-w-3xl space-y-4 pb-24">
      {/* Header */}
      <header className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <button
            type="button"
            onClick={() => navigate(-1)}
            className="mt-0.5 hidden h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-white text-slate-600 shadow-xs transition hover:bg-slate-100 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 md:flex"
            aria-label="Retour"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
          <div>
            <h1 className="text-lg font-extrabold tracking-tight text-slate-900 dark:text-white sm:text-xl">
              Mon profil
            </h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Gérez votre compte Zenbase, votre identité et votre connexion cloud.
            </p>
          </div>
        </div>

        <span
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-bold ${
            !isOnline
              ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
              : isAuthenticated
                ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
          }`}
        >
          {!isOnline ? (
            <>
              <WifiOff className="h-3.5 w-3.5" />
              Hors ligne
            </>
          ) : isAuthenticated ? (
            <>
              <Cloud className="h-3.5 w-3.5" />
              Connecté
            </>
          ) : (
            <>
              <CloudOff className="h-3.5 w-3.5" />
              Local
            </>
          )}
        </span>
      </header>

      {/* Feedback alert */}
      {feedback && (
        <div
          role={feedback.type === 'error' ? 'alert' : 'status'}
          className={`flex items-start gap-2.5 rounded-2xl border p-3.5 text-xs font-semibold shadow-xs ${
            feedback.type === 'success'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200'
              : 'border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-200'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
          )}
          <span className="flex-1">{feedback.message}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="cursor-pointer text-[11px] opacity-70 hover:opacity-100"
          >
            Fermer
          </button>
        </div>
      )}

      {/* Missing config warning */}
      {!isConfigured && (
        <div className="flex items-start gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="space-y-1">
            <p className="font-bold">Configuration Zenbase manquante</p>
            <p className="leading-relaxed">
              Définissez <code className="font-mono font-semibold">VITE_ZENBASE_URL</code> et{' '}
              <code className="font-mono font-semibold">VITE_ZENBASE_API_KEY</code> (clé publique{' '}
              <code className="font-mono">zb_pub_...</code>) dans votre fichier{' '}
              <code className="font-mono font-semibold">.env</code> pour activer l’authentification et la synchronisation cloud.
            </p>
          </div>
        </div>
      )}

      {isLoading ? (
        <div className="flex flex-col items-center justify-center gap-2 rounded-3xl border border-slate-200/80 bg-white py-14 text-slate-500 shadow-xs dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
          <Loader2 className="h-6 w-6 animate-spin text-emerald-600" />
          <span className="text-xs font-medium">Vérification de votre session Zenbase…</span>
        </div>
      ) : isAuthenticated && user ? (
        <>
          {/* Authenticated Profile Identity Card */}
          <section className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900 sm:rounded-3xl sm:p-6">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-center gap-3.5">
                <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl bg-emerald-600 text-lg font-black text-white shadow-sm dark:bg-emerald-500">
                  {initials}
                </div>
                <div className="min-w-0">
                  <h2 className="truncate text-base font-extrabold text-slate-900 dark:text-white sm:text-lg">
                    {displayName}
                  </h2>
                  <p className="flex items-center gap-1.5 truncate text-xs text-slate-500 dark:text-slate-400">
                    <Mail className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{user.email}</span>
                  </p>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    <span className="rounded-md bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300">
                      Auth : {user.auth_method === 'otp' ? 'Code OTP' : 'Mot de passe'}
                    </span>
                    {user.created_at && (
                      <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                        Membre depuis le {formatDate(user.created_at)}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setShowLogoutConfirm(true)}
                disabled={isSigningOut}
                className="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs font-bold text-rose-700 transition hover:bg-rose-100 active:scale-95 disabled:opacity-50 dark:border-rose-900/70 dark:bg-rose-950/40 dark:text-rose-300 dark:hover:bg-rose-900/50"
              >
                <LogOut className="h-4 w-4" />
                <span>Se déconnecter</span>
              </button>
            </div>

            {/* Display name edit form */}
            <form
              onSubmit={handleSaveName}
              className="mt-5 space-y-2 border-t border-slate-100 pt-4 dark:border-slate-800"
            >
              <label
                htmlFor="profile-display-name"
                className="block text-xs font-bold text-slate-700 dark:text-slate-300"
              >
                Nom d’affichage
              </label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  id="profile-display-name"
                  type="text"
                  value={editedName}
                  onChange={(e) => setEditedName(e.target.value)}
                  maxLength={60}
                  placeholder="Votre nom"
                  className="flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs font-medium text-slate-900 outline-none focus:ring-2 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                />
                <button
                  type="submit"
                  disabled={isSavingName || !editedName.trim() || editedName.trim() === displayName}
                  className="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-emerald-700 px-4 py-2.5 text-xs font-bold text-white transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-emerald-600 dark:hover:bg-emerald-700"
                >
                  {isSavingName && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Enregistrer</span>
                </button>
              </div>
            </form>
          </section>

          {/* Cloud Sync Quick Summary Card */}
          <section className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900 sm:rounded-3xl sm:p-5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300">
                  <Cloud className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                    Synchronisation Cloud Zenbase
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    {lastSyncedAt
                      ? `Dernière synchronisation : ${formatDateTime(lastSyncedAt)}`
                      : 'Aucune synchronisation effectuée pour le moment.'}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void syncNow()}
                  disabled={syncStatus === 'syncing' || !isOnline || !isConfigured}
                  className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-emerald-700 px-3.5 py-2 text-xs font-bold text-white transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-emerald-600 dark:hover:bg-emerald-700 sm:flex-none"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${syncStatus === 'syncing' ? 'animate-spin' : ''}`} />
                  <span>{syncStatus === 'syncing' ? 'Synchronisation…' : 'Synchroniser'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => navigate('/settings/cloud-sync')}
                  className="inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs font-bold text-slate-700 transition hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 sm:flex-none"
                >
                  <span>Paramètres Sync</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </section>

          {/* Security / Password Card */}
          <section className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900 sm:rounded-3xl sm:p-5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                  <ShieldCheck className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                    Sécurité du compte
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Modifiez votre mot de passe d’accès Zenbase.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowPasswordForm((prev) => !prev)}
                className="cursor-pointer rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                {showPasswordForm ? 'Annuler' : 'Modifier'}
              </button>
            </div>

            {showPasswordForm && (
              <form
                onSubmit={handleUpdatePassword}
                className="mt-4 space-y-3 border-t border-slate-100 pt-4 dark:border-slate-800"
              >
                <div>
                  <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Mot de passe actuel {user.auth_method === 'otp' ? '(optionnel si compte OTP)' : ''}
                  </label>
                  <input
                    type="password"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    placeholder="••••••••"
                    className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-900 outline-none focus:ring-2 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                  />
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Nouveau mot de passe
                    </label>
                    <input
                      type="password"
                      value={newPassword}
                      onChange={(e) => setNewPassword(e.target.value)}
                      required
                      minLength={6}
                      placeholder="Au moins 6 caractères"
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-900 outline-none focus:ring-2 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs font-semibold text-slate-700 dark:text-slate-300">
                      Confirmer le nouveau mot de passe
                    </label>
                    <input
                      type="password"
                      value={confirmNewPassword}
                      onChange={(e) => setConfirmNewPassword(e.target.value)}
                      required
                      minLength={6}
                      placeholder="Répétez le mot de passe"
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-900 outline-none focus:ring-2 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={isUpdatingPassword || !isOnline}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-bold text-white transition hover:bg-slate-800 disabled:opacity-50 dark:bg-emerald-600 dark:hover:bg-emerald-700"
                >
                  {isUpdatingPassword ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <KeyRound className="h-3.5 w-3.5" />
                  )}
                  <span>Mettre à jour le mot de passe</span>
                </button>
              </form>
            )}
          </section>

          {/* Danger Zone: Permanent Account Deletion */}
          <section className="rounded-2xl border border-rose-200/80 bg-rose-50/40 p-4 shadow-xs dark:border-rose-900/60 dark:bg-rose-950/20 sm:rounded-3xl sm:p-5">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-rose-100 text-rose-700 dark:bg-rose-950/70 dark:text-rose-400">
                  <Trash2 className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-rose-900 dark:text-rose-200">
                    Supprimer mon compte
                  </h3>
                  <p className="mt-0.5 text-xs text-rose-700/90 dark:text-rose-300/80">
                    Supprime définitivement votre compte Zenbase, toutes vos sauvegardes cloud et les données locales de cet appareil.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => {
                  setDeleteConfirmInput('');
                  setShowDeleteAccountModal(true);
                }}
                disabled={!isOnline || isDeletingAccount}
                className="inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2.5 text-xs font-bold text-white shadow-xs transition hover:bg-rose-700 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Supprimer mon compte</span>
              </button>
            </div>
          </section>
        </>
      ) : (
        <>
          {/* Local Profile Card (Not Logged In) */}
          <section className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900 sm:rounded-3xl sm:p-5">
            <div className="flex items-center gap-3">
              <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                <UserIcon className="h-6 w-6" />
              </div>
              <div className="min-w-0 flex-1">
                <h2 className="truncate text-sm font-extrabold text-slate-900 dark:text-white sm:text-base">
                  {displayName}
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Mode local uniquement — connectez-vous pour synchroniser vos données dans le cloud Zenbase.
                </p>
              </div>
            </div>

            <form
              onSubmit={handleSaveName}
              className="mt-4 flex flex-col gap-2 border-t border-slate-100 pt-3.5 dark:border-slate-800 sm:flex-row"
            >
              <input
                type="text"
                value={editedName}
                onChange={(e) => setEditedName(e.target.value)}
                maxLength={60}
                placeholder="Nom local sur cet appareil"
                className="flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs font-medium text-slate-900 outline-none focus:ring-2 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
              />
              <button
                type="submit"
                disabled={isSavingName || !editedName.trim() || editedName.trim() === displayName}
                className="cursor-pointer rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-bold text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-slate-700 dark:hover:bg-slate-600"
              >
                Mettre à jour le nom local
              </button>
            </form>
          </section>

          {/* Zenbase Login / SignUp / OTP Card */}
          <section className="rounded-2xl border border-slate-200/80 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-slate-900 sm:rounded-3xl sm:p-6">
            <div className="mb-4 flex items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-400">
                <Cloud className="h-5 w-5" />
              </div>
              <div>
                <h2 className="text-sm font-extrabold text-slate-900 dark:text-white sm:text-base">
                  Connexion au compte Zenbase
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Retrouvez vos comptes, dépenses, courses et dettes sur tous vos appareils.
                </p>
              </div>
            </div>

            {/* Auth Mode Tabs */}
            <div className="mb-4 grid grid-cols-3 gap-1 rounded-2xl bg-slate-100 p-1 dark:bg-slate-800/80">
              <button
                type="button"
                onClick={() => {
                  setAuthTab('login');
                  setFeedback(null);
                }}
                className={`flex cursor-pointer items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-bold transition ${
                  authTab === 'login'
                    ? 'bg-white text-emerald-800 shadow-xs dark:bg-slate-900 dark:text-emerald-400'
                    : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white'
                }`}
              >
                <LogIn className="h-3.5 w-3.5" />
                <span>Connexion</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setAuthTab('signup');
                  setFeedback(null);
                }}
                className={`flex cursor-pointer items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-bold transition ${
                  authTab === 'signup'
                    ? 'bg-white text-emerald-800 shadow-xs dark:bg-slate-900 dark:text-emerald-400'
                    : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white'
                }`}
              >
                <UserPlus className="h-3.5 w-3.5" />
                <span>Inscription</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setAuthTab('otp');
                  setFeedback(null);
                }}
                className={`flex cursor-pointer items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-bold transition ${
                  authTab === 'otp'
                    ? 'bg-white text-emerald-800 shadow-xs dark:bg-slate-900 dark:text-emerald-400'
                    : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white'
                }`}
              >
                <KeyRound className="h-3.5 w-3.5" />
                <span>Code OTP</span>
              </button>
            </div>

            {!isOnline && (
              <div className="mb-4 flex items-center gap-2 rounded-xl bg-amber-50 px-3 py-2.5 text-xs font-semibold text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                <WifiOff className="h-4 w-4 shrink-0" />
                <span>Une connexion Internet est nécessaire pour vous connecter ou créer un compte.</span>
              </div>
            )}

            {/* Login Form */}
            {authTab === 'login' && (
              <form onSubmit={handleLoginSubmit} className="space-y-3.5">
                <div>
                  <label htmlFor="login-email" className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                    Adresse e-mail
                  </label>
                  <input
                    id="login-email"
                    type="email"
                    autoComplete="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="vous@exemple.com"
                    className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 outline-none focus:ring-2 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                  />
                </div>

                <div>
                  <label htmlFor="login-password" className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                    Mot de passe
                  </label>
                  <div className="relative">
                    <input
                      id="login-password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Votre mot de passe"
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 pr-10 text-sm text-slate-900 outline-none focus:ring-2 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      className="absolute inset-y-0 right-0 flex cursor-pointer items-center px-3 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                      aria-label={showPassword ? 'Masquer le mot de passe' : 'Afficher le mot de passe'}
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={isSubmittingAuth || !isOnline || !isConfigured}
                  className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-emerald-700 py-3 text-sm font-bold text-white shadow-sm transition hover:bg-emerald-800 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-emerald-600 dark:hover:bg-emerald-700"
                >
                  {isSubmittingAuth ? <Loader2 className="h-4 w-4 animate-spin" /> : <LogIn className="h-4 w-4" />}
                  <span>{isSubmittingAuth ? 'Connexion en cours…' : 'Se connecter'}</span>
                </button>
              </form>
            )}

            {/* SignUp Form */}
            {authTab === 'signup' && (
              <form onSubmit={handleSignUpSubmit} className="space-y-3.5">
                <div>
                  <label htmlFor="signup-name" className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                    Nom d’affichage (optionnel)
                  </label>
                  <input
                    id="signup-name"
                    type="text"
                    autoComplete="name"
                    value={signupName}
                    onChange={(e) => setSignupName(e.target.value)}
                    placeholder="Ex. Jean Mukasa"
                    className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 outline-none focus:ring-2 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                  />
                </div>

                <div>
                  <label htmlFor="signup-email" className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                    Adresse e-mail
                  </label>
                  <input
                    id="signup-email"
                    type="email"
                    autoComplete="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="vous@exemple.com"
                    className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 outline-none focus:ring-2 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                  />
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="signup-password" className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                      Mot de passe
                    </label>
                    <input
                      id="signup-password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      required
                      minLength={6}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Min. 6 caractères"
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 outline-none focus:ring-2 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                    />
                  </div>
                  <div>
                    <label htmlFor="signup-confirm" className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                      Confirmer le mot de passe
                    </label>
                    <input
                      id="signup-confirm"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="new-password"
                      required
                      minLength={6}
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="Répétez le mot de passe"
                      className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 outline-none focus:ring-2 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={isSubmittingAuth || !isOnline || !isConfigured}
                  className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-emerald-700 py-3 text-sm font-bold text-white shadow-sm transition hover:bg-emerald-800 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-emerald-600 dark:hover:bg-emerald-700"
                >
                  {isSubmittingAuth ? <Loader2 className="h-4 w-4 animate-spin" /> : <UserPlus className="h-4 w-4" />}
                  <span>{isSubmittingAuth ? 'Création du compte…' : 'Créer mon compte'}</span>
                </button>
              </form>
            )}

            {/* OTP Form */}
            {authTab === 'otp' && (
              <div className="space-y-3.5">
                {!otpSent ? (
                  <form onSubmit={handleSendOtp} className="space-y-3.5">
                    <div>
                      <label htmlFor="otp-email" className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                        Adresse e-mail
                      </label>
                      <input
                        id="otp-email"
                        type="email"
                        autoComplete="email"
                        required
                        value={email}
                        onChange={(e) => setEmail(e.target.value)}
                        placeholder="vous@exemple.com"
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 outline-none focus:ring-2 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={isSubmittingAuth || !isOnline || !isConfigured}
                      className="flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-emerald-700 py-3 text-sm font-bold text-white shadow-sm transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-emerald-600 dark:hover:bg-emerald-700"
                    >
                      {isSubmittingAuth ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mail className="h-4 w-4" />}
                      <span>{isSubmittingAuth ? 'Envoi du code…' : 'Envoyer un code à 6 chiffres'}</span>
                    </button>
                  </form>
                ) : (
                  <form onSubmit={handleVerifyOtp} className="space-y-3.5">
                    <div className="rounded-xl bg-slate-50 p-3 text-xs text-slate-600 dark:bg-slate-800/80 dark:text-slate-300">
                      Code envoyé à <strong className="text-slate-900 dark:text-white">{email}</strong>
                      {otpExpiresAt ? ` (valide jusqu’à ${formatDateTime(otpExpiresAt)})` : ''}.
                    </div>
                    <div>
                      <label htmlFor="otp-code" className="mb-1 block text-xs font-bold text-slate-700 dark:text-slate-300">
                        Code OTP à 6 chiffres
                      </label>
                      <input
                        id="otp-code"
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        maxLength={6}
                        required
                        value={otpCode}
                        onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="123456"
                        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-3 text-center font-mono text-lg font-extrabold tracking-[0.4em] text-slate-900 outline-none focus:ring-2 focus:ring-emerald-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                      />
                    </div>
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <button
                        type="submit"
                        disabled={isSubmittingAuth || otpCode.length < 6 || !isOnline}
                        className="flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl bg-emerald-700 py-3 text-sm font-bold text-white shadow-sm transition hover:bg-emerald-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-emerald-600 dark:hover:bg-emerald-700"
                      >
                        {isSubmittingAuth ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                        <span>Vérifier et se connecter</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setOtpSent(false);
                          setOtpCode('');
                        }}
                        className="cursor-pointer rounded-xl border border-slate-200 px-4 py-3 text-xs font-bold text-slate-600 transition hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                      >
                        Changer d’e-mail
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}
          </section>
        </>
      )}

      <ConfirmModal
        isOpen={showLogoutConfirm}
        onClose={() => setShowLogoutConfirm(false)}
        onConfirm={handleConfirmLogout}
        title="Se déconnecter de Zenbase ?"
        message="Pour éviter tout mélange de données entre comptes sur cet appareil, la déconnexion purgera le stockage local, le cache de session et l’état de synchronisation. Pensez à synchroniser vos données dans le cloud avant de continuer."
        confirmLabel="Se déconnecter et purger"
        isDestructive={true}
      />

      <Modal
        isOpen={showDeleteAccountModal}
        onClose={() => {
          if (!isDeletingAccount) {
            setShowDeleteAccountModal(false);
            setDeleteConfirmInput('');
          }
        }}
        title="Supprimer définitivement votre compte ?"
        description="Cette action est irréversible et ne peut pas être annulée."
        maxWidth="sm"
        dismissible={!isDeletingAccount}
      >
        <form onSubmit={handleConfirmDeleteAccount} className="space-y-4">
          <div className="rounded-2xl border border-rose-200 bg-rose-50 p-3.5 text-xs text-rose-900 dark:border-rose-900/70 dark:bg-rose-950/40 dark:text-rose-200 space-y-1.5">
            <p className="font-bold flex items-center gap-1.5">
              <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
              <span>Compte concerné : {user?.email}</span>
            </p>
            <ul className="list-disc pl-5 space-y-1 text-[11px] leading-relaxed">
              <li>Toutes vos sauvegardes cloud Zenbase et votre profil seront supprimés.</li>
              <li>Toutes les données locales et caches sur cet appareil seront effacés.</li>
              <li>L’accès à ce compte sera définitivement révoqué.</li>
            </ul>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="delete-account-confirm-input"
              className="block text-xs font-bold text-slate-700 dark:text-slate-300"
            >
              Tapez <span className="font-mono text-rose-600 dark:text-rose-400">SUPPRIMER</span> pour confirmer
            </label>
            <input
              id="delete-account-confirm-input"
              type="text"
              autoComplete="off"
              value={deleteConfirmInput}
              onChange={(e) => setDeleteConfirmInput(e.target.value)}
              placeholder="SUPPRIMER"
              disabled={isDeletingAccount}
              className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 font-mono text-xs font-bold uppercase tracking-wider text-slate-900 outline-none focus:ring-2 focus:ring-rose-500 dark:border-slate-700 dark:bg-slate-800 dark:text-white"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => {
                setShowDeleteAccountModal(false);
                setDeleteConfirmInput('');
              }}
              disabled={isDeletingAccount}
              className="cursor-pointer rounded-xl border border-slate-200 px-3.5 py-2 text-xs font-bold text-slate-600 transition hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
            >
              Annuler
            </button>
            <button
              type="submit"
              disabled={isDeletingAccount || deleteConfirmInput.trim().toUpperCase() !== 'SUPPRIMER' || !isOnline}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2 text-xs font-bold text-white shadow-sm transition hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {isDeletingAccount ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
              <span>{isDeletingAccount ? 'Suppression…' : 'Supprimer définitivement'}</span>
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};
