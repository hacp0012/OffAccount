/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_ZENBASE_URL?: string;
  readonly VITE_ZENBASE_API_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
