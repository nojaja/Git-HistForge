/// <reference types="vite/client" />

import type { HistforgeApi } from '@shared/ipc';

declare global {
  interface Window {
    /** Preload（contextBridge）が公開する API。 */
    readonly histforge: HistforgeApi;
  }
}

export {};
