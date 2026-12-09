'use strict';
/**
 * Pont sécurisé entre l'interface (renderer, sans accès Node) et le processus principal.
 * Seules ces fonctions sont exposées à la page.
 */
const { contextBridge, ipcRenderer } = require('electron');

const invoke = async (channel, ...args) => {
  const r = await ipcRenderer.invoke(channel, ...args);
  if (!r.ok) {
    const e = new Error(r.message);
    e.code = r.code;
    throw e;
  }
  return r.data;
};

const subscribe = (channel) => (cb) => {
  const listener = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('claudeSync', {
  get: () => invoke('app:get'),
  probe: (serverUrl) => invoke('auth:probe', serverUrl),
  login: (serverUrl, username, password) => invoke('auth:login', { serverUrl, username, password }),
  logout: () => invoke('auth:logout'),
  acquire: () => invoke('action', 'acquire'),
  release: () => invoke('action', 'release'),
  requestAccess: () => invoke('action', 'request'),
  cancelRequest: () => invoke('action', 'cancel'),
  respond: (accept) => invoke('action', 'respond', { accept }),
  openClaude: () => invoke('action', 'openClaude'),
  setSettings: (patch) => invoke('settings:set', patch),
  history: () => invoke('history:get'),
  events: () => invoke('events:get'),
  stats: (since) => invoke('stats:get', since),
  checkUpdate: () => invoke('update:check'),
  installUpdate: () => invoke('update:install'),
  diagnostics: () => invoke('diag:get'),
  openLogs: () => invoke('diag:open-logs'),
  focusHandled: () => invoke('window:focus-handled'),
  windowControl: (action) => invoke('window:control', action),
  relaunch: () => invoke('app:relaunch'),
  onUpdate: subscribe('app:update'),
  onNotice: subscribe('app:notice'),
  onToast: subscribe('app:toast'),
  onUpdateStatus: subscribe('app:update-status'),
  onWindowState: subscribe('app:window-state'),
});
