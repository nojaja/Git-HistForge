import { contextBridge, ipcRenderer } from 'electron';
import { createHistforgeApi } from './api';

contextBridge.exposeInMainWorld(
  'histforge',
  createHistforgeApi((channel, ...args) => ipcRenderer.invoke(channel, ...args)),
);
