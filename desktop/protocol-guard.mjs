import { accessSync, constants, lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'

/** 桌面端原生剪贴板单次复制最大字符上限（1 MiB 字符） */
export const MAX_CLIPBOARD_CHARS = 1_048_576

/** 允许通过 repocare://open?path= 导航的合法前端页面路由白名单 */
export const ALLOWED_FRONTEND_ROUTES = new Set([
  '/',
  '/chat',
  '/local',
  '/overview',
  '/audit',
  '/issues',
  '/pull-requests',
  '/improvements',
  '/studio',
  '/settings',
  '/evidence',
  '/projects',
  '/account',
  '/login',
  '/register',
  '/workspace',
  '/docs',
])

export function isValidClipboardText(value) {
  return typeof value === 'string' && value.length <= MAX_CLIPBOARD_CHARS
}

export function httpUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null
  try {
    const url = new URL(value)
    return url.hostname && !url.username && !url.password ? url : null
  } catch {
    return null
  }
}

/**
 * 严格校验本机编辑器直达协议（仅允许 vscode://file/ 与 cursor://file/）。
 * 严禁携带用户凭据、控制字符、查询参数或路径穿越片段（..）。
 */
export function ideFileUrl(value) {
  if (typeof value !== 'string' || !/^(?:vscode|cursor):\/\/file\//i.test(value)) return null
  if (hasControlCharacter(value) || value.length > 1024) return null
  // 在 new URL 自动折叠点段之前，先对原始串与解码串严检路径穿越与反斜杠
  if (value.includes('\\') || /(?:^|\/)(?:\.\.|%2e%2e)(?:\/|$)/i.test(value)) return null
  try {
    const rawDecoded = decodeURIComponent(value)
    if (rawDecoded.includes('\\') || /(?:^|\/)\.\.(?:\/|$)/.test(rawDecoded) || hasControlCharacter(rawDecoded)) {
      return null
    }
    const url = new URL(value)
    if (!['vscode:', 'cursor:'].includes(url.protocol.toLowerCase())) return null
    if (url.hostname.toLowerCase() !== 'file' || url.username || url.password || url.port || url.search || url.hash) {
      return null
    }
    const decoded = decodeURIComponent(url.pathname)
    if (!decoded || decoded === '/' || decoded.includes('\\') || /(?:^|\/)\.\.(?:\/|$)/.test(decoded) || hasControlCharacter(decoded)) {
      return null
    }
    return url
  } catch {
    return null
  }
}

export function sameOriginUrl(value, webOrigin) {
  const target = httpUrl(value)
  const base = httpUrl(webOrigin)
  return Boolean(target && base && target.origin === base.origin)
}

function hasControlCharacter(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * 校验给定 pathname 是否命中合法的前端页面路由白名单：
 * 允许白名单精确页面及 /docs/* 文档子页，严禁 /api/*、/_next/*、文档 JSON 接口及未知路径。
 */
export function isAllowedFrontendPathname(pathname) {
  if (
    typeof pathname !== 'string' ||
    !pathname.startsWith('/') ||
    pathname.startsWith('//') ||
    pathname.includes('\\') ||
    pathname.includes('..') ||
    hasControlCharacter(pathname)
  ) {
    return false
  }
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  if (ALLOWED_FRONTEND_ROUTES.has(normalized)) return true
  if (normalized.startsWith('/docs/')) {
    if (
      normalized === '/docs/search-index' ||
      normalized === '/docs/source' ||
      normalized.startsWith('/docs/source/') ||
      normalized.includes('//')
    ) {
      return false
    }
    return /^\/docs\/[^?#\\]+$/.test(normalized)
  }
  return false
}

/**
 * 解析 repocare:// 协议深链并返回安全的前端路由路径。
 */
export function resolveProtocolLinkPath(raw, options = {}) {
  if (typeof raw !== 'string' || !/^repocare:\/\//i.test(raw)) return undefined
  const {
    homePage = '/chat',
    cliPage = '/settings?section=cli',
    giteePage = '/settings?section=gitee',
    getFlippedPath = () => '/local',
  } = options

  try {
    const url = new URL(raw)
    if (url.username || url.password || url.port) return undefined
    switch (url.hostname.toLowerCase()) {
      case 'chat':
        return homePage
      case 'map':
      case 'overview':
        return '/overview'
      case 'drafts':
        return '/improvements'
      case 'studio':
        return '/studio'
      case 'local':
      case 'tree':
        return '/local'
      case 'zone': {
        const target = url.searchParams.get('target')
        if (target === 'local') return '/local'
        if (target === 'remote') return '/overview'
        return undefined
      }
      case 'flip':
        return typeof getFlippedPath === 'function' ? getFlippedPath() : '/local'
      case 'gitee':
        return giteePage
      case 'cli':
        return cliPage
      case 'open': {
        const rawPath = url.searchParams.get('path')
        if (
          typeof rawPath !== 'string' ||
          !rawPath.startsWith('/') ||
          rawPath.startsWith('//') ||
          rawPath.includes('\\') ||
          hasControlCharacter(rawPath) ||
          /(?:^|\/)\.\.(?:\/|$|[?#])/.test(rawPath)
        ) {
          return undefined
        }
        const base = 'https://repocare.invalid'
        const target = new URL(rawPath, base)
        if (target.origin !== base || target.pathname.startsWith('//')) return undefined
        if (!isAllowedFrontendPathname(target.pathname)) return undefined
        const cleanPathname = target.pathname.length > 1 ? target.pathname.replace(/\/+$/, '') : target.pathname
        return cleanPathname + target.search + target.hash
      }
      default:
        return undefined
    }
  } catch {
    return undefined
  }
}

export function extractProtocolPathFromArgv(argv, options = {}) {
  if (!Array.isArray(argv)) return undefined
  for (const arg of argv) {
    const resolved = resolveProtocolLinkPath(arg, options)
    if (resolved) return resolved
  }
  return undefined
}

/**
 * 构造 Windows defaultApp 模式下的协议客户端参数，末尾追加 '--' 防止恶意 URL 注入 Electron/Chromium 参数。
 */
export function buildProtocolClientArgs(entryFilePath) {
  return [resolve(entryFilePath), '--']
}

/**
 * 识别是否为主窗口触发的 GitHub OAuth 授权发起地址或 GitHub OAuth 授权页重定向。
 */
export function isGithubOAuthEntryUrl(value, webOrigin) {
  const parsed = httpUrl(value)
  if (!parsed) return false
  if (sameOriginUrl(parsed.href, webOrigin) && parsed.pathname === '/api/auth/github') {
    return true
  }
  if (
    parsed.protocol === 'https:' &&
    parsed.hostname.toLowerCase() === 'github.com' &&
    (parsed.pathname === '/login/oauth' || parsed.pathname.startsWith('/login/oauth/'))
  ) {
    return true
  }
  return false
}

/**
 * 判定主窗口顶层导航或重定向动作：
 * - allow: 允许同源正常页面导航或受信任的内联加载闪屏
 * - oauth-modal: 拦截主窗口跳出，改为在共享 defaultSession 的模态授权子窗口中完成 GitHub OAuth
 * - open-external: 拦截主窗口跳出，转发至系统默认浏览器打开普通 HTTP(S) 外链
 * - block: 阻断未知协议或异常导航
 */
export function classifyMainWindowNavigation(value, webOrigin, options = {}) {
  if (options.splashUrl && value === options.splashUrl) {
    return { action: 'allow' }
  }
  if (isGithubOAuthEntryUrl(value, webOrigin)) {
    return { action: 'oauth-modal', url: httpUrl(value).href }
  }
  if (sameOriginUrl(value, webOrigin)) {
    return { action: 'allow' }
  }
  const external = httpUrl(value) || ideFileUrl(value)
  if (external) {
    return { action: 'open-external', url: external.href }
  }
  return { action: 'block' }
}

/**
 * 判定 GitHub OAuth 模态授权子窗口内的导航或重定向动作：
 * - allow: 允许 github.com 登录/授权页及同源 /api/auth/github(/callback) 握手
 * - complete-oauth: 当回调成功落回同源工作台页面（如 /workspace、/projects、/overview、/）时自动收口关闭子窗口
 * - open-external: 在 GitHub 页面点击文档/条款等第三方外链时交由系统浏览器打开
 * - block: 阻断非 HTTP(S) 链接
 */
export function classifyOAuthWindowNavigation(value, webOrigin) {
  const parsed = httpUrl(value)
  if (!parsed) return { action: 'block' }
  if (sameOriginUrl(parsed.href, webOrigin)) {
    if (parsed.pathname === '/api/auth/github' || parsed.pathname === '/api/auth/github/callback') {
      return { action: 'allow' }
    }
    return {
      action: 'complete-oauth',
      targetPath: parsed.pathname + parsed.search + parsed.hash,
    }
  }
  if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'github.com') {
    return { action: 'allow' }
  }
  return { action: 'open-external', url: parsed.href }
}

/**
 * Windows 下只要子进程分配过有效 PID，无论其自身是否已退出（exitCode !== null），
 * 都必须调用 taskkill /T /F 清理其派生的孙进程（如 next-server）。
 */
export function shouldExecuteWindowsTaskkill(child) {
  return Boolean(child && Number.isInteger(child.pid) && child.pid > 0)
}

/**
 * 子进程连续快速崩溃保护（默认 30 秒内连续崩溃超过 5 次触发熔断暂停）。
 */
export function evaluateCrashProtection(crashTimestamps = [], now = Date.now(), options = {}) {
  const windowMs = options.windowMs ?? 30_000
  const maxCrashes = options.maxCrashes ?? 5
  const recentCrashes = crashTimestamps.filter(ts => typeof ts === 'number' && now - ts <= windowMs)
  recentCrashes.push(now)
  if (recentCrashes.length > maxCrashes) {
    return { tripped: true, recentCrashes, delayMs: 0 }
  }
  const attemptIndex = Math.max(0, recentCrashes.length - 1)
  const delayMs = Math.min(1000 * 2 ** Math.min(attemptIndex, 4), 15_000)
  return { tripped: false, recentCrashes, delayMs }
}

/**
 * 主进程退出时同步直接清理属于当前 PID 的 desktop-bridge.json，
 * 避免冷启动 node + tsx 子进程引发数秒卡顿与二次重入异常。
 */
export function removeOwnedBridgeFileSync(bridgePath, expectedPid) {
  if (typeof bridgePath !== 'string' || !bridgePath.trim() || !Number.isInteger(expectedPid) || expectedPid <= 0) {
    return false
  }
  const stat = lstatSync(bridgePath, { throwIfNoEntry: false })
  if (!stat?.isFile()) return false
  try {
    const record = JSON.parse(readFileSync(bridgePath, 'utf8'))
    if (record?.pid !== expectedPid) return false
  } catch (error) {
    if (error instanceof SyntaxError || error?.code === 'ENOENT') return false
    throw error
  }
  try {
    unlinkSync(bridgePath)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

/**
 * 智能探测当前系统 PATH 是否已安装全局 repocare 命令，未安装时回退至 'npm run repocare'。
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [platform]
 */
export function resolveCliLaunchCommand(env = process.env, platform = process.platform) {
  const rawPath = env?.PATH || env?.Path || ''
  const candidates = platform === 'win32'
    ? ['repocare.cmd', 'repocare.exe', 'repocare.bat', 'repocare']
    : ['repocare']
  const checkMode = platform === 'win32' ? constants.F_OK : constants.X_OK

  for (const segment of rawPath.split(delimiter)) {
    const dir = segment.trim().replace(/^"|"$/g, '')
    if (!dir) continue
    for (const binName of candidates) {
      try {
        const target = join(dir, binName)
        if (!lstatSync(target, { throwIfNoEntry: false })?.isFile()) continue
        accessSync(target, checkMode)
        return 'repocare'
      } catch {
        // 继续扫描下一个 PATH 目录
      }
    }
  }
  return 'npm run repocare'
}

/**
 * 构造极简精致的内联 Data URL 启动加载闪屏（兼容亮/暗色与 prefers-reduced-motion）。
 */
export function buildSplashDataUrl(theme = 'light') {
  const dark = theme === 'dark'
  const bg = dark ? '#111718' : '#ebeae4'
  const surface = dark ? '#172022' : '#f5f4ef'
  const border = dark ? 'rgba(237,242,240,0.10)' : 'rgba(28,39,41,0.10)'
  const fg = dark ? '#edf2f0' : '#1c2729'
  const muted = dark ? '#93a3a0' : '#5b686a'
  const accent = dark ? '#34d399' : '#176957'

  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
<title>RepoCare Desktop</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; user-select: none;
    background: ${bg}; color: ${fg};
    font-family: "Segoe UI Variable Text", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif;
  }
  .drag-bar {
    position: fixed; top: 0; left: 0; right: 0; height: 48px;
    -webkit-app-region: drag;
  }
  .stage {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    width: 100%; height: 100%; padding: 32px;
  }
  .card {
    display: flex; flex-direction: column; align-items: center; gap: 18px;
    padding: 36px 44px; border-radius: 20px;
    background: ${surface}; border: 1px solid ${border};
    box-shadow: 0 18px 48px rgba(0, 0, 0, ${dark ? '0.32' : '0.06'});
  }
  .ring {
    width: 40px; height: 40px; border-radius: 50%;
    border: 3px solid ${border}; border-top-color: ${accent};
    animation: spin 0.95s cubic-bezier(0.45, 0.05, 0.55, 0.95) infinite;
  }
  .title { font-size: 16px; font-weight: 600; letter-spacing: 0.01em; }
  .sub { font-size: 13px; color: ${muted}; }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) {
    .ring { animation: none; border-color: ${accent}; opacity: 0.85; }
  }
</style>
</head>
<body>
  <div class="drag-bar" aria-hidden="true"></div>
  <main class="stage" role="status" aria-live="polite">
    <div class="card">
      <div class="ring" aria-hidden="true"></div>
      <div class="title">正在启动 RepoCare 本地守护引擎…</div>
      <div class="sub">正在准备本地数据库、治理工作台与 CLI 免密桥接通道</div>
    </div>
  </main>
</body>
</html>`
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}
