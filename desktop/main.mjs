import nextEnv from '@next/env'
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, session, shell, Tray } from 'electron'
import { Buffer } from 'node:buffer'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import {
  buildProtocolClientArgs,
  buildSplashDataUrl,
  classifyMainWindowNavigation,
  classifyOAuthWindowNavigation,
  evaluateCrashProtection,
  extractProtocolPathFromArgv,
  httpUrl,
  ideFileUrl,
  isValidClipboardText,
  removeOwnedBridgeFileSync,
  resolveCliLaunchCommand,
  resolveProtocolLinkPath,
  sameOriginUrl,
  shouldExecuteWindowsTaskkill,
} from './protocol-guard.mjs'

const { loadEnvConfig } = nextEnv
const entryFile = fileURLToPath(import.meta.url)
const directory = dirname(entryFile)
const root = dirname(directory)
const version = '0.4.0'
const appId = 'local.repocare.desktop'
const shortcut = 'CommandOrControl+Shift+R'
const smoke = process.argv.includes('--smoke-test')
const windows = process.platform === 'win32'
const tsx = join(root, 'node_modules/tsx/dist/cli.mjs')
const helper = join(directory, 'bridge-helper.ts')
const preload = join(directory, 'preload.cjs')
const iconFile = join(directory, windows ? 'icon.ico' : 'icon.png')
const iconFallback = join(directory, 'icon.png')
const systemTool = name => join(process.env.SystemRoot || 'C:\\Windows', 'System32', name)

if (windows) app.setAppUserModelId(appId)
const homePage = '/chat'
const cliPage = '/settings?section=cli'
const giteePage = '/settings?section=gitee'
let windowTheme = 'light'
let activeSplashUrl = ''

function titleBarOverlayFor(theme) {
  return theme === 'dark'
    ? { color: '#00000000', symbolColor: '#edf2f0', height: 48 }
    : { color: '#00000000', symbolColor: '#1c2729', height: 48 }
}

const children = new Set()
const services = new Map()
const retries = new Set()
let runtime, childEnv, bridgePath, webUrl, owner, tokenPrefix
let mainWindow, oauthWindow, tray, importing, pendingPath, smokeDirectory
let cliLaunchCommand = 'npm run repocare'
let registeredShortcut = false
let usingExternalWeb = false
let externalWebOnline = false
let stopping = false
let cleanedUp = false
let bridgeStarted = false
let writingAuditCookie = false
let sessionSyncTimer
let syncingSessionPromise = null
let pendingSessionResync = false
let pendingWorkspaceNotify = false

function findNode() {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const options = { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 4000 }
  const found = spawnSync(windows ? systemTool('where.exe') : 'which', windows ? ['node'] : ['-a', 'node'], options)
  const candidates = (found.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  const probe = 'require("node:sqlite").DatabaseSync; console.log(process.versions.node)'
  let compatible
  for (const executable of new Set(candidates)) {
    if (!/^node(?:\.exe)?$/i.test(basename(executable))) continue
    const result = spawnSync(executable, ['-e', probe], options)
    const major = Number.parseInt(result.stdout, 10)
    if (result.status !== 0 || !(major >= 22)) continue
    if (major >= 24) return { executable, env }
    compatible ??= { executable, env }
  }
  if (compatible) return compatible
  env.ELECTRON_RUN_AS_NODE = '1'
  const embedded = spawnSync(process.execPath, ['-e', probe], options)
  if (embedded.status === 0 && Number.parseInt(embedded.stdout, 10) >= 22) return { executable: process.execPath, env }
  throw new Error('未找到支持 node:sqlite 的 Node.js，请将 Node.js 24 加入 PATH。')
}

function startChild(args, stdio) {
  if (stopping) throw new Error('桌面端正在退出。')
  const child = spawn(runtime.executable, args, {
    cwd: root, env: childEnv, windowsHide: true, detached: !windows, stdio,
  })
  child.stdin?.on('error', () => {
    // 忽略子进程提前关闭标准输入时的管道错误；主进程存活期间保持写端打开作为父子生命线
  })
  children.add(child)
  child.once('close', () => children.delete(child))
  return child
}

// Next 和 tsx 均可能再派生孙进程（如 next-server），无论包装进程自身是否已退出均须整树清理。
function killTree(child) {
  if (!shouldExecuteWindowsTaskkill(child)) return
  if (!windows) {
    try { process.kill(-child.pid, 'SIGKILL') } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
    return
  }
  const result = spawnSync(systemTool('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
    windowsHide: true, stdio: 'ignore', timeout: 5000,
  })
  // taskkill 退出码 128 代表目标进程树已不存在；其余非零状态且子进程仍存活时调用 child.kill() 兜底
  if (result.status !== 0 && result.status !== 128 && child.exitCode === null && child.signalCode === null) {
    try { child.kill() } catch { /* 进程可能已同步退出 */ }
  }
}

function supervise(name, args, crashTimestamps = []) {
  // 使用 pipe stdin 作为内核级父子生命线：主进程被强杀时内核立即关闭管道，Worker 监听 stdin end 自动退出
  const child = startChild(args, ['pipe', 'inherit', 'inherit'])
  services.set(name, child)
  notifyRuntimeChange()

  child.once('error', () => console.error(`[desktop] ${name} 进程启动失败。`))
  child.once('close', () => {
    services.delete(name)
    if (stopping) return
    killTree(child)
    notifyRuntimeChange()

    const guard = evaluateCrashProtection(crashTimestamps, Date.now(), { windowMs: 30_000, maxCrashes: 5 })
    if (guard.tripped) {
      console.error(`[desktop] ${name} 在 30 秒内连续崩溃超过 5 次，已暂停自动拉起以防端口争用刷屏。`)
      notifyRuntimeChange()
      return
    }
    console.warn(`[desktop] ${name} 已退出，${guard.delayMs} ms 后重启。`)
    const timer = setTimeout(() => {
      retries.delete(timer)
      if (!stopping) supervise(name, args, guard.recentCrashes)
    }, guard.delayMs)
    retries.add(timer)
  })
}

function runHelper(command, args, timeout) {
  return new Promise((resolveResult, reject) => {
    const child = startChild([tsx, helper, command, ...args], ['ignore', 'pipe', 'ignore'])
    const chunks = []
    let bytes = 0
    const fail = () => {
      killTree(child)
      reject(new Error(`桥接命令 ${command} 未成功完成。`))
    }
    const timer = setTimeout(fail, timeout)
    child.stdout.on('data', chunk => {
      bytes += chunk.length
      if (bytes > 1024 * 1024) {
        child.stdout.destroy()
        fail()
        return
      }
      chunks.push(chunk)
    })
    child.once('error', fail)
    child.once('close', code => {
      clearTimeout(timer)
      if (code === 0) {
        try { resolveResult(JSON.parse(Buffer.concat(chunks).toString('utf8'))); return } catch { /* 安全错误不含令牌或仓库文本。 */ }
      }
      reject(new Error(`桥接命令 ${command} 返回失败或无效 JSON。`))
    })
  })
}

function freePort(port) {
  return new Promise((accept, reject) => {
    const socket = createServer()
    socket.once('error', reject)
    socket.listen(port, '127.0.0.1', () => {
      const selected = socket.address().port
      socket.close(error => error ? reject(error) : accept(selected))
    })
  })
}

async function resolveWebTarget() {
  if (process.env.REPOCARE_DESKTOP_URL?.trim()) {
    const url = httpUrl(process.env.REPOCARE_DESKTOP_URL.trim())
    if (!url || url.search || url.hash) throw new Error('REPOCARE_DESKTOP_URL 必须是有效的 HTTP(S) 工作台地址。')
    return { url: url.href.replace(/\/+$/, ''), port: null, external: true }
  }
  const port = await freePort(3210).catch(error => {
    if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') throw error
    return freePort(0)
  })
  return { url: `http://127.0.0.1:${port}`, port, external: false }
}

function startManagedServices(port) {
  const mode = existsSync(join(root, '.next/BUILD_ID')) ? 'start' : 'dev'
  supervise('web', [join(root, 'node_modules/next/dist/bin/next'), mode, '--hostname', '127.0.0.1', '--port', String(port)])
  if (!smoke) {
    for (const [name, file] of [['audit', 'audit'], ['agent', 'agent'], ['repro', 'reproduction']]) {
      supervise(name, [tsx, join(root, `scripts/${file}-worker.ts`)])
    }
  }
}

async function waitForWeb(timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs
  let route = '/api/health'
  while (!stopping && Date.now() < deadline) {
    try {
      const response = await fetch(webUrl + route, {
        redirect: 'manual',
        signal: globalThis.AbortSignal.timeout(Math.max(1, Math.min(4000, deadline - Date.now()))),
      })
      if (response.status === 503 && route === '/api/health') {
        const health = await response.json()
        if (health.status === 'degraded' && health.database === true) return
      } else {
        await response.body?.cancel()
        if (response.ok) return
        if (response.status === 404) route = '/'
      }
    } catch { /* 首次编译或监听尚未完成。 */ }
    await delay(Math.max(0, Math.min(250, deadline - Date.now())))
  }
  throw new Error(`等待 Web 工作台就绪超时（${Math.round(timeoutMs / 1000)} 秒）。`)
}

function flippedWorkspacePath() {
  if (!mainWindow || mainWindow.isDestroyed()) return '/local'
  const contents = mainWindow.webContents
  if (contents.isDestroyed() || contents.isLoadingMainFrame()) return '/local'
  const url = httpUrl(contents.getURL())
  if (!url) return '/local'
  return ['/overview', '/issues', '/pull-requests', '/improvements'].includes(url.pathname) ? '/local' : '/overview'
}

function linkPath(raw) {
  return resolveProtocolLinkPath(raw, {
    homePage,
    cliPage,
    giteePage,
    getFlippedPath: flippedWorkspacePath,
  })
}

function focusWindow() {
  if (!mainWindow || mainWindow.isDestroyed() || smoke || stopping) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  if (windows) mainWindow.setAlwaysOnTop(true)
  mainWindow.show()
  mainWindow.focus()
  if (windows) mainWindow.setAlwaysOnTop(false)
}

function sameOrigin(value) {
  return sameOriginUrl(value, webUrl)
}

function navigate(path) {
  focusWindow()
  if (!path) return
  pendingPath = path
  sendPendingPath()
}

function sendPendingPath() {
  const contents = mainWindow?.webContents
  if (pendingPath && contents && !contents.isDestroyed() && !contents.isLoadingMainFrame() && sameOrigin(contents.getURL())) {
    contents.send('desktop:navigate', pendingPath)
    pendingPath = undefined
  }
}

async function openExternal(value) {
  const url = httpUrl(value) || ideFileUrl(value)
  if (!url) return false
  try { await shell.openExternal(url.href); return true } catch { return false }
}

function status() {
  const running = name => {
    if (name === 'web' && usingExternalWeb) return externalWebOnline
    const child = services.get(name)
    return Boolean(child?.pid && child.exitCode === null && child.signalCode === null)
  }
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
  return {
    isDesktop: true,
    appVersion: version,
    platform: process.platform,
    pid: process.pid,
    webUrl: webUrl || '',
    bridgePath: bridgePath || '',
    tokenPrefix: tokenPrefix || '',
    shortcut: registeredShortcut ? shortcut : '',
    protocol: 'repocare://',
    activeOwner: owner || undefined,
    fullscreen: Boolean(win?.isFullScreen()),
    maximized: Boolean(win?.isMaximized()),
    workers: {
      web: running('web'),
      audit: running('audit'),
      agent: running('agent'),
      repro: running('repro'),
    },
  }
}

function broadcastRuntimeChange() {
  const contents = mainWindow?.webContents
  if (!contents || contents.isDestroyed() || !sameOrigin(contents.getURL())) return
  contents.send('desktop:runtime-change', status())
}

function broadcastWorkspaceSync() {
  const contents = mainWindow?.webContents
  if (!contents || contents.isDestroyed() || !sameOrigin(contents.getURL())) return
  contents.send('desktop:workspace-sync')
}

function notifyRuntimeChange() {
  if (stopping) return
  rebuildTrayMenu()
  broadcastRuntimeChange()
}

async function setAuditSessionCookie(targetOwner) {
  if (!webUrl || !targetOwner) return
  writingAuditCookie = true
  try {
    await session.defaultSession.cookies.set({
      url: webUrl,
      name: 'repocare_audit_session',
      value: targetOwner,
      httpOnly: true,
      sameSite: 'lax',
      secure: webUrl.startsWith('https:'),
      path: '/',
    })
  } finally {
    writingAuditCookie = false
  }
}

async function readActiveLoginCookie() {
  if (!webUrl) return undefined
  const cookies = await session.defaultSession.cookies.get({ url: webUrl, name: 'repocare_login' })
  const nowSec = Date.now() / 1000
  return cookies.find(item => !item.expirationDate || item.expirationDate > nowSec)?.value
}

async function syncSessionNow(forceWorkspaceNotify = false) {
  if (stopping || !webUrl || !bridgeStarted) return
  if (syncingSessionPromise) {
    pendingSessionResync = true
    pendingWorkspaceNotify ||= forceWorkspaceNotify
    return syncingSessionPromise
  }

  syncingSessionPromise = (async () => {
    try {
      const loginToken = await readActiveLoginCookie()
      const helperArgs = [
        '--web-url', webUrl,
        '--pid', String(process.pid),
        '--version', version,
        ...(loginToken ? ['--login-token', loginToken] : []),
      ]
      const synced = await runHelper('sync-session', helperArgs, 20_000)
      if (!synced?.record?.owner || stopping) return

      const previousOwner = owner
      const previousPrefix = tokenPrefix
      owner = synced.record.owner
      tokenPrefix = synced.record.tokenPrefix

      if (!synced.authenticated) {
        const auditCookies = await session.defaultSession.cookies.get({ url: webUrl, name: 'repocare_audit_session' })
        if (!auditCookies.some(item => item.value === owner)) {
          await setAuditSessionCookie(owner)
        }
      }

      if (previousOwner !== owner || previousPrefix !== tokenPrefix || synced.reissued) {
        notifyRuntimeChange()
      }
      if (previousOwner !== owner || forceWorkspaceNotify) {
        broadcastWorkspaceSync()
      }
    } catch (error) {
      if (!stopping) {
        console.warn('[desktop] 会话身份桥接同步未完成：', error.message)
      }
    } finally {
      syncingSessionPromise = null
      if (pendingSessionResync && !stopping) {
        const nextForce = pendingWorkspaceNotify
        pendingSessionResync = false
        pendingWorkspaceNotify = false
        void syncSessionNow(nextForce)
      }
    }
  })()

  return syncingSessionPromise
}

function scheduleSessionSync(forceWorkspaceNotify = false) {
  if (stopping) return
  pendingWorkspaceNotify ||= forceWorkspaceNotify
  clearTimeout(sessionSyncTimer)
  sessionSyncTimer = setTimeout(() => {
    const force = pendingWorkspaceNotify
    pendingWorkspaceNotify = false
    void syncSessionNow(force)
  }, 60)
}

function attachCookieSessionWatcher() {
  session.defaultSession.cookies.on('changed', (_event, cookie, _cause, removed) => {
    if (stopping || !webUrl) return
    if (cookie.name !== 'repocare_login' && cookie.name !== 'repocare_audit_session') return
    const expectedHost = httpUrl(webUrl)?.hostname?.toLowerCase()
    const cookieDomain = (cookie.domain || '').replace(/^\.+/, '').toLowerCase()
    if (expectedHost && cookieDomain && cookieDomain !== expectedHost) return

    if (cookie.name === 'repocare_audit_session') {
      if (writingAuditCookie) return
      if (!removed && cookie.value === owner) return
    }
    scheduleSessionSync(cookie.name === 'repocare_login')
  })
}

async function pickLocalRepo() {
  const selection = await dialog.showOpenDialog(mainWindow, { title: '选择本地 Git 仓库目录', properties: ['openDirectory'] })
  const selectedDir = selection.filePaths[0]
  if (selection.canceled || !selectedDir || stopping) return { canceled: true }
  try {
    // 导入前确保使用窗口当前最新的会话身份（登录账户或活跃匿名工作区）
    await syncSessionNow(false)
    const result = await runHelper('import-repo', ['--owner', owner, '--dir', selectedDir], 300_000)
    return { ...result, directory: selectedDir, canceled: false }
  } catch {
    return { canceled: false, directory: selectedDir, error: '本地仓库导入失败，请检查 Git 仓库目录和数据库。' }
  }
}

function pickOnce() {
  importing ??= pickLocalRepo().finally(() => { importing = undefined })
  return importing
}

function historySnapshot(contents = mainWindow?.webContents) {
  if (!contents || contents.isDestroyed()) return { canGoBack: false, canGoForward: false }
  const nav = contents.navigationHistory
  const canGoBack = nav ? Boolean(nav.canGoBack()) : Boolean(contents.canGoBack?.())
  const canGoForward = nav ? Boolean(nav.canGoForward()) : Boolean(contents.canGoForward?.())
  return { canGoBack, canGoForward }
}

function broadcastHistoryState() {
  const contents = mainWindow?.webContents
  if (!contents || contents.isDestroyed() || !sameOrigin(contents.getURL())) return
  contents.send('desktop:history-state', historySnapshot(contents))
}

function stepHistory(direction) {
  const contents = mainWindow?.webContents
  if (!contents || contents.isDestroyed()) return { canGoBack: false, canGoForward: false }
  const nav = contents.navigationHistory
  if (direction === 'forward') {
    if (nav ? nav.canGoForward() : contents.canGoForward?.()) {
      if (nav) nav.goForward()
      else contents.goForward()
    }
  } else if (nav ? nav.canGoBack() : contents.canGoBack?.()) {
    if (nav) nav.goBack()
    else contents.goBack()
  }
  return historySnapshot(contents)
}

function registerIpc() {
  function handle(channel, action, fallbackOnStop) {
    ipcMain.handle(channel, (event, ...args) => {
      const contents = mainWindow?.webContents
      const trusted = Boolean(contents && event.sender === contents && event.senderFrame === contents.mainFrame && sameOrigin(event.senderFrame.url))
      if (stopping && (trusted || !contents)) return fallbackOnStop()
      if (stopping || !trusted) {
        throw new Error('仅允许来自桌面工作台主页面的请求。')
      }
      return action(...args)
    })
  }
  handle('desktop:get-status', status, status)
  handle('desktop:pick-local-repo', pickOnce, () => ({ canceled: true }))
  handle('desktop:open-external', openExternal, () => false)
  handle('desktop:copy-text', text => {
    if (!isValidClipboardText(text)) return false
    clipboard.writeText(text)
    return true
  }, () => false)
  handle('desktop:set-theme', nextTheme => {
    const resolved = nextTheme === 'dark' ? 'dark' : 'light'
    windowTheme = resolved
    nativeTheme.themeSource = resolved
    if (windows && mainWindow && !mainWindow.isDestroyed() && typeof mainWindow.setTitleBarOverlay === 'function') {
      try { mainWindow.setTitleBarOverlay(titleBarOverlayFor(resolved)) } catch { /* 兼容不支持 overlay 的系统窗口模式 */ }
    }
    return true
  }, () => false)
  handle('desktop:get-history', () => historySnapshot(), () => ({ canGoBack: false, canGoForward: false }))
  handle('desktop:go-history', direction => stepHistory(direction === 'forward' ? 'forward' : 'back'), () => ({ canGoBack: false, canGoForward: false }))
}

function appIconPath() {
  if (existsSync(iconFile)) return iconFile
  if (existsSync(iconFallback)) return iconFallback
  return undefined
}

function renderFallbackTrayBitmap(size) {
  const bitmap = Buffer.alloc(size * size * 4)
  const scale = size / 16
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const x = Math.floor(px / scale)
      const y = Math.floor(py / scale)
      if (x < 1 || x >= 15 || y < 1 || y >= 15) continue
      // 绘制翡翠深绿背景上的品牌 C 形星环与开口能量节点
      const topBottom = (y === 4 || y === 11) && x >= 5 && x <= 10
      const leftSpine = x >= 4 && x <= 5 && y >= 5 && y <= 10
      const spark = x >= 10 && x <= 11 && y >= 7 && y <= 8
      bitmap.writeUInt32LE(topBottom || leftSpine || spark ? 0xffffffff : 0xff176957, (py * size + px) * 4)
    }
  }
  return bitmap
}

function createScaledTrayImage(image1x, image2x) {
  const multiScale = nativeImage.createEmpty()
  multiScale.addRepresentation({ scaleFactor: 1.0, width: 16, height: 16, buffer: image1x.toPNG() })
  multiScale.addRepresentation({ scaleFactor: 2.0, width: 32, height: 32, buffer: image2x.toPNG() })
  return multiScale
}

function trayIcon() {
  const source = existsSync(iconFallback) ? iconFallback : appIconPath()
  if (source) {
    const loaded = nativeImage.createFromPath(source)
    if (!loaded.isEmpty()) {
      const img1x = loaded.resize({ width: 16, height: 16, quality: 'best' })
      const img2x = loaded.resize({ width: 32, height: 32, quality: 'best' })
      return createScaledTrayImage(img1x, img2x)
    }
  }
  const fallback1x = nativeImage.createFromBitmap(renderFallbackTrayBitmap(16), { width: 16, height: 16 })
  const fallback2x = nativeImage.createFromBitmap(renderFallbackTrayBitmap(32), { width: 32, height: 32 })
  return createScaledTrayImage(fallback1x, fallback2x)
}

function rebuildTrayMenu() {
  if (!tray || tray.isDestroyed?.()) return
  const snapshot = status()
  const { workers } = snapshot
  const onlineCount = [workers.web, workers.audit, workers.agent, workers.repro].filter(Boolean).length
  const dot = flag => (flag ? '● 在线' : '○ 离线')

  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示 RepoCare Desktop', click: focusWindow },
    {
      label: `本地守护引擎 (${onlineCount}/4 在线)`,
      submenu: [
        { label: `Web 工作台服务：${dot(workers.web)}`, enabled: false },
        { label: `治理体检 Worker：${dot(workers.audit)}`, enabled: false },
        { label: `智能体调查 Worker：${dot(workers.agent)}`, enabled: false },
        { label: `隔离双版复现 Worker：${dot(workers.repro)}`, enabled: false },
      ],
    },
    { type: 'separator' },
    { label: '新建智能体对话', click: () => navigate(`${homePage}?new=1`) },
    { label: '切换至本地开发空间', click: () => navigate('/local') },
    { label: '切换至远端协同空间', click: () => navigate('/overview') },
    { label: '上下轮转工作空间 (Alt+Z)', click: () => navigate(flippedWorkspacePath()) },
    { type: 'separator' },
    {
      label: '选择本地 Git 仓库导入…',
      click: async () => {
        focusWindow()
        try {
          const result = await pickOnce()
          if (result.canceled || stopping) return
          if (result.error) {
            await dialog.showMessageBox(mainWindow, { type: 'error', message: result.error })
            return
          }
          const currentUrl = mainWindow?.webContents?.getURL()
          if (sameOrigin(currentUrl) && httpUrl(currentUrl)?.pathname === '/local') {
            // 已在 /local 页面时通过 IPC 通道无白屏热同步最新工作树，避免整页重载闪烁
            broadcastWorkspaceSync()
          } else {
            navigate('/local')
            broadcastWorkspaceSync()
          }
        } catch {
          if (!stopping) console.error('[desktop] 无法打开本地仓库选择器。')
        }
      },
    },
    { label: 'Gitee / GitHub 远端接入设置', click: () => navigate(giteePage) },
    { label: '打开 CLI 终端联动中心', click: () => navigate(cliPage) },
    {
      label: `复制终端 TUI 启动命令 (${cliLaunchCommand})`,
      click: () => clipboard.writeText(cliLaunchCommand),
    },
    { type: 'separator' },
    { label: '彻底退出', click: () => app.quit() },
  ]))
}

function installControls() {
  cliLaunchCommand = resolveCliLaunchCommand(process.env, process.platform)
  tray = new Tray(trayIcon())
  tray.setToolTip('RepoCare Desktop')
  rebuildTrayMenu()
  tray.on('click', focusWindow)
  registeredShortcut = globalShortcut.register(shortcut, () => {
    if (mainWindow?.isVisible() && mainWindow.isFocused()) mainWindow.hide()
    else focusWindow()
  })
}

function openGithubOAuthWindow(targetUrl) {
  if (stopping || !mainWindow || mainWindow.isDestroyed()) return
  if (oauthWindow && !oauthWindow.isDestroyed()) {
    oauthWindow.focus()
    void oauthWindow.loadURL(targetUrl).catch(() => {})
    return
  }

  oauthWindow = new BrowserWindow({
    width: 560,
    height: 720,
    parent: mainWindow,
    modal: true,
    show: false,
    title: 'GitHub 授权登录 — RepoCare',
    icon: appIconPath(),
    autoHideMenuBar: true,
    backgroundColor: windowTheme === 'dark' ? '#111718' : '#ebeae4',
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  })

  const oauthContents = oauthWindow.webContents
  oauthContents.setWindowOpenHandler(({ url }) => {
    const decision = classifyOAuthWindowNavigation(url, webUrl)
    if (decision.action === 'open-external') void openExternal(decision.url)
    return { action: 'deny' }
  })

  function handleOAuthNavigation(event, navUrl, isMainFrame = true) {
    if (!isMainFrame) return
    const decision = classifyOAuthWindowNavigation(navUrl, webUrl)
    if (decision.action === 'allow') return
    event.preventDefault()

    if (decision.action === 'complete-oauth') {
      const closingWin = oauthWindow
      oauthWindow = undefined
      if (closingWin && !closingWin.isDestroyed()) closingWin.close()
      void syncSessionNow(true).then(() => {
        const currentPathname = httpUrl(mainWindow?.webContents?.getURL())?.pathname
        if (currentPathname === '/login' || currentPathname === '/register') {
          navigate(decision.targetPath || '/overview')
        } else {
          broadcastWorkspaceSync()
        }
      })
      return
    }

    if (decision.action === 'open-external') {
      void openExternal(decision.url)
    }
  }

  oauthContents.on('will-frame-navigate', event => {
    handleOAuthNavigation(event, event.url, event.isMainFrame)
  })
  oauthContents.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
    handleOAuthNavigation(event, url ?? event.url, isMainFrame ?? event.isMainFrame ?? true)
  })
  oauthContents.on('will-attach-webview', event => event.preventDefault())

  oauthWindow.once('ready-to-show', () => {
    if (!stopping && oauthWindow && !oauthWindow.isDestroyed()) {
      oauthWindow.show()
      oauthWindow.focus()
    }
  })
  oauthWindow.on('closed', () => {
    oauthWindow = undefined
  })

  void oauthWindow.loadURL(targetUrl).catch(() => {})
}

function createMainWindow() {
  Menu.setApplicationMenu(null)
  mainWindow = new BrowserWindow({
    width: 1420,
    height: 900,
    minWidth: 1080,
    minHeight: 720,
    show: false,
    title: 'RepoCare Desktop',
    icon: appIconPath(),
    autoHideMenuBar: true,
    backgroundColor: windowTheme === 'dark' ? '#111718' : '#ebeae4',
    ...(windows
      ? { titleBarStyle: 'hidden', titleBarOverlay: titleBarOverlayFor(windowTheme) }
      : process.platform === 'darwin'
        ? { titleBarStyle: 'hiddenInset' }
        : {}),
    webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true },
  })

  const contents = mainWindow.webContents
  contents.setWindowOpenHandler(({ url }) => {
    const decision = classifyMainWindowNavigation(url, webUrl)
    if (decision.action === 'oauth-modal') {
      openGithubOAuthWindow(decision.url)
    } else if (decision.action === 'open-external') {
      void openExternal(decision.url)
    }
    return { action: 'deny' }
  })

  function handleMainNavigation(event, navUrl, isMainFrame = true) {
    if (!isMainFrame) return
    const decision = classifyMainWindowNavigation(navUrl, webUrl, { splashUrl: activeSplashUrl })
    if (decision.action === 'allow') return
    event.preventDefault()
    if (decision.action === 'oauth-modal') {
      openGithubOAuthWindow(decision.url)
    } else if (decision.action === 'open-external') {
      void openExternal(decision.url)
    }
  }

  contents.on('will-frame-navigate', event => {
    handleMainNavigation(event, event.url, event.isMainFrame)
  })
  contents.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
    handleMainNavigation(event, url ?? event.url, isMainFrame ?? event.isMainFrame ?? true)
  })
  contents.on('will-attach-webview', event => event.preventDefault())

  contents.on('did-finish-load', () => {
    sendPendingPath()
    broadcastHistoryState()
    broadcastRuntimeChange()
  })
  contents.on('did-navigate', broadcastHistoryState)
  contents.on('did-navigate-in-page', broadcastHistoryState)

  mainWindow.on('app-command', (_event, cmd) => {
    if (cmd === 'browser-backward') stepHistory('back')
    else if (cmd === 'browser-forward') stepHistory('forward')
  })

  for (const winEvent of ['enter-full-screen', 'leave-full-screen', 'maximize', 'unmaximize']) {
    mainWindow.on(winEvent, () => notifyRuntimeChange())
  }

  mainWindow.on('close', event => {
    if (tray && !stopping) {
      event.preventDefault()
      mainWindow.hide()
    }
  })
  mainWindow.on('closed', () => {
    mainWindow = undefined
  })
}

function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
  stopping = true
  clearTimeout(sessionSyncTimer)
  for (const timer of retries) clearTimeout(timer)
  retries.clear()
  for (const child of children) killTree(child)
  children.clear()
  services.clear()
  if (!bridgeStarted || !bridgePath) return
  bridgeStarted = false
  removeOwnedBridgeFileSync(bridgePath, process.pid)
  if (smoke && existsSync(bridgePath) && JSON.parse(readFileSync(bridgePath, 'utf8')).pid === process.pid) {
    throw new Error('桌面桥接清理失败。')
  }
}

function finish(code, smokeVerified = false) {
  if (stopping) return
  if (smoke && !smokeVerified) code = 1
  try {
    cleanup()
    if (registeredShortcut) globalShortcut.unregister(shortcut)
    tray?.destroy()
    if (smokeVerified && code === 0) {
      console.log('DESKTOP_SMOKE_OK', JSON.stringify({ pid: process.pid, webUrl, appVersion: version, preload: true }))
    }
  } catch (error) {
    console.error('[desktop]', error.message)
    code = 1
  }
  app.exit(code)
}

function installSessionSecurityLocks() {
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false)
  })
  session.defaultSession.setPermissionCheckHandler(() => false)
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', event => {
      event.preventDefault()
    })
  })
}

async function start() {
  for (const file of [preload, helper, tsx]) {
    if (!existsSync(file)) throw new Error(`缺少桌面运行依赖：${file}`)
  }

  const explicitDbPath = process.env.REPOCARE_DB_PATH?.trim()
  const explicitAppUrl = process.env.REPOCARE_APP_URL?.trim()
  loadEnvConfig(root)

  if (smoke) {
    smokeDirectory = mkdtempSync(join(tmpdir(), 'repocare-smoke-'))
    app.setPath('userData', smokeDirectory)
  }

  runtime = findNode()
  bridgePath = resolve(
    process.env.REPOCARE_DESKTOP_BRIDGE_PATH?.trim() ||
    join(smokeDirectory || join(homedir(), '.repocare'), 'desktop-bridge.json'),
  )
  const configuredDbPath = smoke
    ? (explicitDbPath || join(smokeDirectory, 'repocare.sqlite'))
    : (process.env.REPOCARE_DB_PATH?.trim() || join('data', 'repocare.sqlite'))

  await app.whenReady()
  installSessionSecurityLocks()

  const smokeTimeout = smoke
    ? setTimeout(() => {
        console.error('[desktop] 桌面页面加载或 preload 自检超时。')
        finish(1)
      }, 45_000)
    : undefined

  const webTarget = await resolveWebTarget()
  webUrl = webTarget.url
  usingExternalWeb = webTarget.external

  childEnv = {
    ...runtime.env,
    REPOCARE_DESKTOP_BRIDGE_PATH: bridgePath,
    REPOCARE_DB_PATH: resolve(root, configuredDbPath),
    REPOCARE_APP_URL: explicitAppUrl || webUrl,
    REPOCARE_PARENT_WATCH: '1',
  }

  registerIpc()
  createMainWindow()
  if (!smoke) installControls()

  if (!webTarget.external) {
    startManagedServices(webTarget.port)
  }

  const existingLoginToken = await readActiveLoginCookie()
  bridgeStarted = true
  const record = await runHelper(
    'init-bridge',
    [
      '--web-url', webUrl,
      '--pid', String(process.pid),
      '--version', version,
      ...(existingLoginToken ? ['--login-token', existingLoginToken] : []),
    ],
    20_000,
  )
  if (record?.pid !== process.pid || record.webUrl !== webUrl || !record.owner || !record.plainToken || !record.tokenPrefix) {
    throw new Error('桥接记录与当前桌面会话不匹配。')
  }
  owner = record.owner
  tokenPrefix = record.tokenPrefix

  if (!existingLoginToken) {
    await setAuditSessionCookie(owner)
  }
  attachCookieSessionWatcher()
  notifyRuntimeChange()

  let splashTimer
  if (!smoke) {
    splashTimer = setTimeout(() => {
      if (stopping || !mainWindow || mainWindow.isDestroyed()) return
      activeSplashUrl = buildSplashDataUrl(windowTheme)
      void mainWindow
        .loadURL(activeSplashUrl)
        .then(() => focusWindow())
        .catch(() => {})
    }, 800)
  }

  try {
    await waitForWeb(smoke ? 45_000 : 180_000)
  } finally {
    clearTimeout(splashTimer)
  }

  if (usingExternalWeb) {
    externalWebOnline = true
    notifyRuntimeChange()
  }

  const initial = smoke ? cliPage : pendingPath || homePage
  // 冷启动直接加载目标深链，避免 React 尚未挂载 onNavigate 时丢失初始路由
  await mainWindow.loadURL(webUrl + initial)
  activeSplashUrl = ''
  sendPendingPath()
  notifyRuntimeChange()

  if (!smoke) {
    focusWindow()
    return
  }

  const cookies = session.defaultSession.cookies
  const mounted = await mainWindow.webContents.executeJavaScript('Boolean(window.repocareDesktop && window.repocareDesktop.isDesktop)')
  const snapshot = await mainWindow.webContents.executeJavaScript('window.repocareDesktop.getStatus()')
  const stored = JSON.parse(readFileSync(bridgePath, 'utf8'))
  const cookie = await cookies.get({ url: webUrl, name: 'repocare_audit_session' })
  if (
    mounted !== true ||
    stored.pid !== process.pid ||
    stored.owner !== owner ||
    stored.plainToken !== record.plainToken ||
    !cookie.some(value => value.httpOnly && value.value === owner) ||
    snapshot.pid !== process.pid ||
    snapshot.activeOwner !== owner ||
    mainWindow.webContents.getURL() !== webUrl + cliPage
  ) {
    throw new Error('桌面自检失败：请检查 preload、桥接文件与工作区 Cookie。')
  }
  clearTimeout(smokeTimeout)
  finish(0, true)
}

if (!smoke && !app.requestSingleInstanceLock()) {
  app.quit()
} else {
  if (!smoke) {
    const fromArgv = argv => extractProtocolPathFromArgv(argv, {
      homePage,
      cliPage,
      giteePage,
      getFlippedPath: flippedWorkspacePath,
    })
    pendingPath = fromArgv(process.argv)
    app.on('second-instance', (_event, argv) => navigate(fromArgv(argv)))
    app.on('open-url', (event, url) => { event.preventDefault(); navigate(linkPath(url)) })
    if (process.defaultApp) app.setAsDefaultProtocolClient('repocare', process.execPath, buildProtocolClientArgs(entryFile))
    else app.setAsDefaultProtocolClient('repocare')
    app.on('activate', focusWindow)
  }
  app.on('before-quit', event => { event.preventDefault(); finish(0) })
  process.once('exit', () => {
    cleanup()
    // 只回收本次 mkdtemp 创建的目录；Windows 的 Chromium 缓存可能仍被系统占用。
    if (smokeDirectory) {
      try { rmSync(smokeDirectory, { recursive: true, force: true }) } catch { /* 系统临时目录负责剩余缓存。 */ }
    }
  })
  process.once('SIGINT', () => finish(0))
  process.once('SIGTERM', () => finish(0))
  start().catch(error => {
    console.error('[desktop]', error.message)
    finish(1)
  })
}
