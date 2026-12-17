import { contextBridge, ipcRenderer } from 'electron';
import { createHistforgeApi } from './api';

contextBridge.exposeInMainWorld(
  'histforge',
  createHistforgeApi((channel, ...args) => ipcRenderer.invoke(channel, ...args), {
    subscribe(channel, listener) {
      const handler = (_event: unknown, message: unknown): void => listener(message);
      ipcRenderer.on(channel, handler);
      return () => {
        ipcRenderer.removeListener(channel, handler);
      };
    },
  }),
);
