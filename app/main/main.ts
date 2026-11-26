import fs from 'node:fs'
import os from 'node:os'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { app, BrowserWindow, dialog, powerMonitor, ipcMain, nativeImage, nativeTheme, net, powerSaveBlocker, protocol, shell } from 'electron'
import { spawnThumbnailProcess } from './thumb-process.ts'
import { pathToFileURL } from 'node:url'
import { INVOKE_CHANNELS, MEDIA_SCHEME, STATE_CHANNEL, type AppState } from '../shared/api.ts'
import { GalleryService } from './gallery-service.ts'
import { windowColours } from '../shared/themes.ts'
import { MapTiles } from './map-tiles.ts'
import { rangeResponse } from '../../src/media/ranges.ts'
import { preparePackagedSmoke, runPackagedSmoke } from './packaged-smoke.ts'
import { POWERSHELL } from '../../src/shell/powershell.ts'
import { recordRequest, startStallRecorder } from './stall-recorder.ts'

declare const THEIA_DEVELOPMENT: boolean
const devHarnessDir = THEIA_DEVELOPMENT && !app.isPackaged ? process.env.PHOTOS_DEV_DIR : undefined
const smokeDirectory = app.commandLine.getSwitchValue('theia-smoke-dir')
if (smokeDirectory) app.setPath('userData', path.join(path.resolve(smokeDirectory), 'profile'))
// Development only: a separate profile (its own vault list and settings), so
// trying the app out never opens the real vaults.
const devProfile = THEIA_DEVELOPMENT && !app.isPackaged ? process.env.THEIA_DEV_PROFILE : undefined
if (devProfile && !smokeDirectory) app.setPath('userData', path.resolve(devProfile))
// All existing media helpers use these names. Prefer the shipped tools only
// inside this process, without modifying the user's system PATH.
if (app.isPackaged) process.env.PATH = `${path.join(process.resourcesPath, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`

/**
 * Electron entry. Creates the window, serves images and videos on a custom
 * scheme, wires PhotosApi channels to the service, and keeps the machine awake
 * during a save. Everything else lives in GalleryService.
 */

/** Matches --titlebar-h in polish.css. */
const TITLEBAR_HEIGHT = 44

let win: BrowserWindow | null = null
let service: GalleryService | null = null
let blocker: number | null = null
let mapTiles: MapTiles | null = null
nativeTheme.themeSource = 'dark'

// Branding is independent of the existing profile's on-disk identity.
// Preserve a custom userData path, such as the integration test profile.
const initialProfile = app.getPath('userData')
if (path.resolve(initialProfile).toLowerCase() === path.resolve(app.getPath('appData'), app.getName()).toLowerCase()) {
  app.setPath('userData', path.join(app.getPath('appData'), 'photos-win-prototype'))
}
app.setName('Theia')

// Stacks in logs point at source files, not the bundle.
process.setSourceMapsEnabled(true)
// Where the window waited on this process, and on what: logs\stalls.log.
startStallRecorder(path.join(app.getPath('userData'), 'logs'))

/**
 * The last line of defence. An error nothing caught, in this process, used to
 * end in Electron's "A JavaScript error occurred in the main process" box: an
 * unplugged vault drive did it, through a SQLite error from a timer. Now it is
 * written to logs\main-errors.log under the profile folder, and the drives are
 * checked, since an unplugged one is the likeliest cause; the app carries on.
 */
const errorLog = path.join(app.getPath('userData'), 'logs', 'main-errors.log')
function logMainError(kind: string, e: unknown) {
  console.error(`[${kind}]`, e)
  try {
    fs.mkdirSync(path.dirname(errorLog), { recursive: true })
    // Kept small: the newest megabyte or so, the one before as .old.
    if ((fs.statSync(errorLog, { throwIfNoEntry: false })?.size ?? 0) > 1024 * 1024) fs.renameSync(errorLog, `${errorLog}.old`)
    fs.appendFileSync(errorLog, `${new Date().toISOString()} ${kind}: ${(e as Error)?.stack ?? String(e)}\n`)
  } catch {
    /* nowhere to write it: the console has it */
  }
  void service?.checkDrives()
}
process.on('uncaughtException', (e) => logMainError('uncaught exception', e))
process.on('unhandledRejection', (e) => logMainError('unhandled rejection', e))

// Thumbnails and videos are files on disk. Serving them on a scheme of our own
// lets <img> and <video> load them directly, with range requests for seeking,
// instead of shipping bytes over IPC.
protocol.registerSchemesAsPrivileged([
  { scheme: MEDIA_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
])

if (!app.requestSingleInstanceLock()) app.quit()
app.on('second-instance', () => {
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.focus()
})

/**
 * Windows 11 (22H2, build 22621) and later draw an acrylic material behind a
 * window: the desktop shows through, blurred and tinted, the way glass on a
 * Mac takes on the wallpaper. Theia lets it through the sidebar and the
 * title bar when Liquid Glass is on. Older Windows keeps an opaque window.
 */
const ACRYLIC = process.platform === 'win32' && Number(os.release().split('.')[2] ?? 0) >= 22621

function acrylicOn(): boolean {
  return ACRYLIC && (service?.snapshot().settings.liquidGlass ?? true)
}

/** The window and its caption buttons in the theme's colours, at start and whenever the theme changes. */
function themedWindow(): { bg: string; text: string; dark: boolean } {
  const s = service?.snapshot().settings
  const c = s ? windowColours(s.theme, s.customTheme) : { bg: '#18181a', text: '#f1f1f3' }
  return { ...c, dark: luminanceOf(c.bg) < 0.4 }
}

function luminanceOf(hex: string): number {
  const n = parseInt(hex.slice(1), 16)
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255
}

function applyWindowTheme() {
  if (!win) return
  const { bg, text, dark } = themedWindow()
  // The acrylic takes its tint from the system theme: match the app's.
  nativeTheme.themeSource = dark ? 'dark' : 'light'
  const glass = acrylicOn()
  win.setBackgroundMaterial(glass ? 'acrylic' : 'none')
  win.setBackgroundColor(glass ? '#00000000' : bg)
  win.setTitleBarOverlay({ color: glass ? '#00000000' : bg, symbolColor: text, height: TITLEBAR_HEIGHT })
}

function createWindow() {
  const colours = themedWindow()
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 860,
    minHeight: 560,
    title: 'Theia',
    icon: path.join(__dirname, 'theia-logo.png'),
    backgroundColor: acrylicOn() ? '#00000000' : colours.bg,
    backgroundMaterial: acrylicOn() ? 'acrylic' : 'none',
    show: false,
    // Theia draws its own title bar with a full-size logo (TitleBar.tsx).
    // Windows keeps drawing the caption buttons, in Theia's colours.
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: acrylicOn() ? '#00000000' : colours.bg, symbolColor: colours.text, height: TITLEBAR_HEIGHT },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: !devHarnessDir && !smokeDirectory,
    },
  })
  win.removeMenu()
  win.once('ready-to-show', () => win?.show())
  win.webContents.once('did-finish-load', () => win?.show())
  // The window tells the page whether the desktop can show through it.
  void win.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { acrylic: ACRYLIC ? '1' : '0' } })
  applyWindowTheme()
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e) => e.preventDefault())
  win.on('closed', () => (win = null))
}

app.whenReady().then(async () => {
  if (smokeDirectory) await preparePackagedSmoke(path.resolve(smokeDirectory))
  service = new GalleryService({
    userData: app.getPath('userData'),
    publish: (state: AppState) => win?.webContents.send(STATE_CHANNEL, state),
    pickFolder: async (title, defaultPath) => {
      const r = await dialog.showOpenDialog(win!, { title, defaultPath, properties: ['openDirectory', 'createDirectory'] })
      return r.canceled ? null : (r.filePaths[0] ?? null)
    },
    pickFiles: async (title, defaultPath) => {
      const r = await dialog.showOpenDialog(win!, {
        title,
        defaultPath,
        properties: ['openFile', 'multiSelections'],
        filters: [
          { name: 'Photos & Videos', extensions: ['jpg', 'jpeg', 'png', 'heic', 'heif', 'webp', 'gif', 'dng', 'avif', 'tif', 'tiff', 'mp4', 'mov', 'm4v', '3gp', 'mkv', 'webm'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      })
      return r.canceled ? [] : r.filePaths
    },
    pickSavePath: async (title, defaultPath, filters) => {
      const r = await dialog.showSaveDialog(win!, { title, defaultPath, filters, properties: ['showOverwriteConfirmation', 'createDirectory'] })
      return r.canceled ? null : (r.filePath ?? null)
    },
    printImage,
    openPath: async (p) => {
      const err = await shell.openPath(p)
      if (err) throw new Error(err)
    },
    showInFolder: (p) => shell.showItemInFolder(p),
    openExternal: (url) => shell.openExternal(url),
    trash: (file) => shell.trashItem(file),
    recycleBinLimit,
    // Thumbnails in their own process: a decoder crash costs one thumbnail, not the app.
    spawnThumbnailProcess,
    // Shipped with the app (electron-builder extraResources), never downloaded.
    modelsDir: app.isPackaged
      ? path.join(process.resourcesPath, 'models')
      : path.join(app.getAppPath(), '.release-tools', 'models'),
    setBusy: (busy) => {
      if (busy && blocker === null) blocker = powerSaveBlocker.start('prevent-app-suspension')
      if (!busy && blocker !== null) {
        powerSaveBlocker.stop(blocker)
        blocker = null
      }
    },
  })

  mapTiles = new MapTiles({
    cacheRoot: path.join(app.getPath('userData'), 'map-tiles'),
    enabled: () => service?.mapsEnabled() ?? false,
    fetch: (url, init) => net.fetch(url, init),
    userAgent: `Theia/${app.getVersion()} (Windows photo library app)`,
  })

  // photos-media://media/<source>/<what>/<key>, and photos-media://map/<z>/<x>/<y>
  protocol.handle(MEDIA_SCHEME, async (req) => {
    try {
      const url = new URL(req.url)
      if (url.hostname === 'map') return await mapTiles!.get(url.pathname)
      const [source, what, key] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
      if (!source || !what || !key) return new Response('bad request', { status: 400 })
      const m = await service!.media(source, what, key)
      const notFound = () => {
        if (process.env.PHOTOS_DEV_DIR) console.warn(`[media] 404 ${what} ${key}`)
        return new Response('not found', { status: 404 })
      }
      if (!m) return notFound()
      // Range answers by hand: protocol.handle does not do them, and without
      // a 206 a video cannot seek. Videos and previews can change (a
      // conversion finishing), so only images are cached for long.
      const cache = 'no-store'
      // No existsSync first: a missing file shows up as ENOENT from the
      // asynchronous read, without a blocking stat on the main thread.
      const res = await rangeResponse('path' in m ? { file: m.path } : { source: m.source }, req.headers.get('range'), {
        'Content-Type': m.mime,
        'Cache-Control': cache,
      }).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return null
        throw e
      })
      if (!res) return notFound()
      if (process.env.PHOTOS_DEV_DIR && what === 'video') {
        console.warn(`[media] video ${req.headers.get('range')} -> ${res.status} ${res.headers.get('content-range')} ${res.headers.get('content-length')}`)
      }
      return res
    } catch (e) {
      console.error(`[media] ${req.url}:`, (e as Error).message)
      return new Response((e as Error).message, { status: 500 })
    }
  })

  const methods: Record<string, string> = { getState: 'snapshot', save: 'saveItems' }
  for (const channel of INVOKE_CHANNELS) {
    ipcMain.handle(`photos:${channel}`, (_e, ...args: unknown[]) => recordRequest(channel, async () => {
      const fn = (service as unknown as Record<string, (...a: unknown[]) => unknown>)[methods[channel] ?? channel]
      const result = await fn!.apply(service, args)
      if (['setUpProtection', 'lockVault', 'setHidden', 'remove', 'closeVault'].includes(channel)) await win?.webContents.session.clearCache()
      if (channel === 'setSettings' && !service!.mapsEnabled()) mapTiles?.cancel()
      if (channel === 'setSettings') applyWindowTheme()
      return result
    }))
  }

  createWindow()
  await win!.webContents.session.clearCache()
  if (smokeDirectory) await runPackagedSmoke(path.resolve(smokeDirectory), win!)
  else service.start()
  // Hidden and Recently Deleted lock again when Windows locks or sleeps.
  // Like the Lock button, including the window's own cache of what it showed.
  const lockEverything = () => {
    service?.lockAll()
    void win?.webContents.session.clearCache()
  }
  powerMonitor.on('lock-screen', lockEverything)
  powerMonitor.on('suspend', lockEverything)
  if (THEIA_DEVELOPMENT && devHarnessDir) startDevHarness(devHarnessDir)
})

app.on('window-all-closed', () => app.quit())
app.on('before-quit', () => {
  void service?.stop()
})

/**
 * Development only, with PHOTOS_DEV_DIR set. Writes the window to window.png
 * and the state to state.json every couple of seconds, and runs lines from
 * commands.txt in the window as JavaScript (`js <code>`) or on the service
 * (`<method> <args>`). Lets the app be checked end to end without anyone at
 * the mouse.
 */
function startDevHarness(dir: string) {
  fs.mkdirSync(dir, { recursive: true })
  const commands = path.join(dir, 'commands.txt')
  fs.writeFileSync(commands, '')
  setInterval(async () => {
    if (!win || !service) return
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(service.snapshot(), null, 2))
    // Encoding the PNG blocks this process ~200 ms: off while measuring stalls.
    if (process.env.THEIA_DEV_NO_CAPTURE) return
    // stayAwake: a window behind others stops painting, and the capture goes stale.
    const img = await win.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })
    fs.writeFileSync(path.join(dir, 'window.png'), img.toPNG())
  }, 1500)

  let offset = 0
  setInterval(() => {
    const text = fs.readFileSync(commands, 'utf8')
    if (text.length <= offset) return
    const lines = text.slice(offset).split(/\r?\n/).filter(Boolean)
    offset = text.length
    for (const line of lines) {
      console.log(`[dev] ${line}`)
      // `size <width> <height>`: the window at another size, to check the layout.
      const size = /^size (\d+) (\d+)$/.exec(line.trim())
      if (size) {
        win?.setSize(Number(size[1]), Number(size[2]))
        continue
      }
      if (line.startsWith('js ')) {
        win?.webContents
          .executeJavaScript(line.slice(3))
          .then((r) => fs.writeFileSync(path.join(dir, 'js-result.json'), JSON.stringify(r ?? null, null, 2)))
          .catch((e) => console.error('[dev] js failed', e))
        continue
      }
      const [name, ...args] = line.trim().split(/\s+/)
      const fn = (service as unknown as Record<string, (...a: unknown[]) => unknown>)[name!]
      if (typeof fn === 'function') void Promise.resolve(fn.apply(service, args)).catch((e) => console.error(`[dev] ${name}`, e))
    }
  }, 300)
}

/**
 * The Windows print dialog for one picture: a hidden page holding just the
 * picture, fitted to the paper, turned to landscape when the picture is wide.
 * Resolves when printing was sent or cancelled.
 */
async function printImage(file: string): Promise<void> {
  const { width, height } = nativeImage.createFromPath(file).getSize()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'theia-print-'))
  const page = path.join(dir, 'print.html')
  const src = pathToFileURL(file).href
  fs.writeFileSync(page, `<!doctype html><meta charset="utf-8"><title>${path.basename(file).replace(/[<&>]/g, '')}</title>
<style>@page { margin: 8mm } html, body { margin: 0; height: 100%; background: #fff }
img { display: block; width: 100%; height: 100%; object-fit: contain }</style><img src="${src.replace(/"/g, '%22')}">`)
  const printer = new BrowserWindow({ show: false, parent: win ?? undefined, webPreferences: { sandbox: true, javascript: false } })
  try {
    await printer.loadFile(page)
    await new Promise<void>((resolve, reject) => {
      printer.webContents.print({ silent: false, printBackground: true, landscape: width > height }, (ok, reason) => {
        // Cancelling the dialog is not a failure.
        if (ok || /cancel/i.test(reason)) resolve()
        else reject(new Error(`The picture didn’t print: ${reason}`))
      })
    })
  } finally {
    printer.destroy()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * The Recycle Bin's size limit for the drive holding `dir`. Windows keeps it
 * per volume in the registry (MaxCapacity, in MB), and deletes anything bigger
 * outright instead of recycling it, so deleting a vault checks it first.
 */
function recycleBinLimit(dir: string): Promise<{ maxBytes: number; nukeOnDelete: boolean } | null> {
  const drive = path.parse(path.resolve(dir)).root.slice(0, 1)
  if (!/^[A-Za-z]$/.test(drive)) return Promise.resolve(null)
  const script = [
    `$v = Get-Volume -DriveLetter ${drive} -ErrorAction Stop`,
    `$g = [regex]::Match($v.UniqueId, '[{][0-9a-fA-F-]+[}]').Value`,
    `$k = Get-ItemProperty -Path ('HKCU:/Software/Microsoft/Windows/CurrentVersion/Explorer/BitBucket/Volume/' + $g) -ErrorAction Stop`,
    `@{ max = [int64]$k.MaxCapacity; nuke = [int]$k.NukeOnDelete } | ConvertTo-Json -Compress`,
  ].join('; ')
  return new Promise((resolve) => {
    execFile(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 15000 }, (err, out) => {
      if (err) return resolve(null)
      try {
        const j = JSON.parse(out) as { max: number; nuke: number }
        resolve(j.max > 0 ? { maxBytes: j.max * 1024 * 1024, nukeOnDelete: j.nuke === 1 } : null)
      } catch {
        resolve(null)
      }
    })
  })
}
