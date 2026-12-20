// PRELOAD for the terminal window: typed keys and sizes out, tabs and output in. Nothing else.
// Type-only import: each sandboxed preload must be a single self-contained file (see preload/confirm.ts).

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { ConsoleApi, ConsoleTab, IPC } from '../shared/ipc'

const C: Pick<typeof IPC, 'consoleReady' | 'consoleInput' | 'consoleResize' | 'consoleClose' | 'consoleSelected' | 'consoleTabs' | 'consoleData' | 'consoleSelect'> = {
  consoleReady: 'console:ready',
  consoleInput: 'console:input',
  consoleResize: 'console:resize',
  consoleClose: 'console:close',
  consoleSelected: 'console:selected',
  consoleTabs: 'console:tabs',
  consoleData: 'console:data',
  consoleSelect: 'console:select'
}

function on<A extends unknown[]>(channel: string, callback: (...args: A) => void): () => void {
  const listener = (_e: IpcRendererEvent, ...args: unknown[]): void => callback(...(args as A))
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: ConsoleApi = {
  ready: () => ipcRenderer.send(C.consoleReady),
  input: (id, data) => ipcRenderer.send(C.consoleInput, id, data),
  resize: (id, cols, rows) => ipcRenderer.send(C.consoleResize, id, cols, rows),
  close: (id) => ipcRenderer.send(C.consoleClose, id),
  selected: (id) => ipcRenderer.send(C.consoleSelected, id),
  onTabs: (cb) => on<[ConsoleTab[]]>(C.consoleTabs, cb),
  onData: (cb) => on<[number, string]>(C.consoleData, cb),
  onSelect: (cb) => on<[number]>(C.consoleSelect, cb)
}

contextBridge.exposeInMainWorld('dreamwalkerConsole', api)
