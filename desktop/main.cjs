// Electron shell: starts the office server as a child Node process and opens it in a window.
const { app, BrowserWindow, shell } = require('electron')
const { spawn } = require('node:child_process')
const path = require('node:path')

app.setName('CrewDesk')

const root = path.join(__dirname, '..')
let server = null
let mainWindow = null

function startServer() {
  const env = { ...process.env, HOST: '127.0.0.1', ELECTRON_RUN_AS_NODE: '1' }
  // Wait for our own child to bind. A different app might already occupy the configured port.
  return new Promise((resolve, reject) => {
    server = spawn(process.execPath, [path.join(root, 'dist', 'server', 'index.js')], {
      cwd: root, env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true,
    })
    const timer = setTimeout(() => reject(new Error('CrewDesk server did not start')), 30000)
    server.once('error', (error) => { clearTimeout(timer); reject(error) })
    server.once('exit', (code) => {
      clearTimeout(timer)
      server = null
      if (!app.isQuitting) {
        reject(new Error('CrewDesk server exited with code ' + code))
        if (mainWindow) app.quit()
      }
    })
    server.on('message', (message) => {
      if (message?.type !== 'listening' || !Number.isInteger(message.port)) return
      clearTimeout(timer)
      resolve('http://127.0.0.1:' + message.port + '/')
    })
  })
}

async function createWindow(appUrl) {
  const win = new BrowserWindow({
    width: 1320,
    height: 940,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#111111',
    title: 'CrewDesk',
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#141414', symbolColor: '#8f8f8f', height: 40 },
    webPreferences: { contextIsolation: true, sandbox: true },
  })
  mainWindow = win
  win.webContents.setWindowOpenHandler(({ url }) => {
    const protocol = URL.canParse(url) ? new URL(url).protocol : ''
    if (protocol === 'http:' || protocol === 'https:') {
      void shell.openExternal(url).catch((error) => console.error('[desktop] cannot open external URL', error))
    }
    return { action: 'deny' }
  })
  const isLocal = (url) => { try { return new URL(url).origin === new URL(appUrl).origin } catch { return false } }
  const session = win.webContents.session
  session.setPermissionCheckHandler((contents, permission, origin, details) => permission === 'media' &&
    contents === win.webContents && isLocal(origin) && isLocal(contents.getURL()) && details.mediaType === 'audio')
  session.setPermissionRequestHandler((contents, permission, callback, details) => callback(permission === 'media' &&
    contents === win.webContents && isLocal(details.requestingUrl) && isLocal(contents.getURL()) &&
    details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio'))
  win.webContents.on('will-navigate', (event, url) => { if (!isLocal(url)) event.preventDefault() })
  await win.loadURL(appUrl)
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  app.whenReady().then(async () => {
    try {
      await createWindow(await startServer())
    } catch (err) {
      console.error(err)
      app.quit()
    }
  })

  app.on('window-all-closed', () => app.quit())

  app.on('before-quit', () => {
    app.isQuitting = true
    if (server) server.kill()
  })
}
