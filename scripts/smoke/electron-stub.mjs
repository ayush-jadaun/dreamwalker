// Lets the smoke test import the app's modules in plain Node (no Electron, no bundler):
//   'electron' becomes inert stubs (nothing here runs a tool; we only read the tool list), and
//   extensionless relative imports ('./tool') find their .ts file, as the bundler does.
export async function resolve(specifier, context, next) {
  if (specifier === 'electron') return { url: 'data:text/javascript,' + encodeURIComponent(STUB), shortCircuit: true }
  try {
    return await next(specifier, context)
  } catch (err) {
    if (!specifier.startsWith('.')) throw err
    for (const ext of ['.ts', '/index.ts']) {
      try {
        return await next(specifier + ext, context)
      } catch {}
    }
    throw err
  }
}
const names = ['BrowserWindow', 'Menu', 'Tray', 'app', 'clipboard', 'desktopCapturer', 'dialog', 'globalShortcut', 'ipcMain', 'nativeImage', 'powerSaveBlocker', 'safeStorage', 'screen', 'session', 'shell']
const STUB = `const s = new Proxy(function () {}, { get: (t, k) => (k === 'then' ? undefined : s), apply: () => s, construct: () => s });\n` +
  names.map((n) => `export const ${n} = s;`).join('\n') + '\nexport default s;'
