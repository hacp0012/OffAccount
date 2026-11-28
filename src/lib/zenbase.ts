import { Zenbase } from '@hacp0012/zenbase-sdk';

const rawUrl = (import.meta.env.VITE_ZENBASE_URL ?? '').trim();
const rawApiKey = (import.meta.env.VITE_ZENBASE_API_KEY ?? '').trim();

const hasForbiddenSecretKey = rawApiKey.startsWith('zb_sec_');

if (hasForbiddenSecretKey) {
  console.error(
    '[Zenbase] Une clé secrète (zb_sec_...) a été détectée côté client. Utilisez uniquement une clé publique (zb_pub_...) dans VITE_ZENBASE_API_KEY.',
  );
}

export const ZENBASE_CONFIG = {
  url: rawUrl,
  apiKey: hasForbiddenSecretKey ? '' : rawApiKey,
  isConfigured: Boolean(rawUrl && rawApiKey && !hasForbiddenSecretKey),
  hasForbiddenSecretKey,
} as const;

let clientInstance: Zenbase | null = null;

if (ZENBASE_CONFIG.isConfigured) {
  clientInstance = new Zenbase({
    endpoint: ZENBASE_CONFIG.url,
    apiKey: ZENBASE_CONFIG.apiKey,
    timeoutMs: 15000,
  });
}

/**
 * Instance singleton du client Zenbase configurée via `.env`.
 * Peut être `null` si `VITE_ZENBASE_URL` ou `VITE_ZENBASE_API_KEY` ne sont pas définis.
 */
export const zb: Zenbase | null = clientInstance;

export function requireZenbase(): Zenbase {
  if (ZENBASE_CONFIG.hasForbiddenSecretKey) {
    throw new Error(
      'Configuration Zenbase invalide : utilisez une clé publique (zb_pub_...) dans VITE_ZENBASE_API_KEY.',
    );
  }
  if (!zb) {
    throw new Error(
      'Zenbase n’est pas configuré. Vérifiez VITE_ZENBASE_URL et VITE_ZENBASE_API_KEY dans le fichier .env.',
    );
  }
  return zb;
}
