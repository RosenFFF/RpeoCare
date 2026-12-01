import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CliCommandContext, CliLocalConfig, CliOutputFormat, ParsedCliArgs } from '../contracts/cli-bridge';
import type { DesktopBridgeRecord } from '../contracts/desktop';

const booleanFlags = new Set([
  'json', 'strict-pass', 'strict', 'plan', 'push', 'create-draft', 'include-tests', 'diff', 'endpoints',
  'mermaid', 'fail-on-high', 'apply', 'dry-run', 'force', 'probe-web', 'help', 'version',
  'local-only', 'no-banner', 'tui-snapshot', 'no-tui', 'config',
]);
const valueFlags = new Set([
  'format', 'out', 'web-url', 'token', 'summary-file', 'draft-out', 'manifest', 'target-file',
  'baseline', 'patched', 'test-file', 'shared-test-path', 'cmd', 'signal', 'regression-cmd', 'framework', 'attempts',
  'title', 'path', 'ci', 'hooks', 'prompt', 'once', 'mode', 'file', 'tui', 'effort',
  'repo-url', 'branch', 'target-repo', 'target-branch', 'prefix', 'patch-id', 'zone', 'type',
]);
const outputFormats: readonly CliOutputFormat[] = ['table', 'json', 'markdown', 'sarif', 'github'];
const defaultWebUrl = 'http://127.0.0.1:3000';

export function parseCliArgs(argv: string[], subcommandCommands = new Set(['sync', 'drafts', 'completion', 'bridge', 'local'])): ParsedCliArgs {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  let command = '';
  let subcommand: string | undefined;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] === '-p' ? '--prompt' : argv[index];
    if (arg === '--') {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (!arg.startsWith('-')) {
      if (!command) command = arg;
      else if (subcommand === undefined && subcommandCommands.has(command)) subcommand = arg;
      else positionals.push(arg);
      continue;
    }
    if (arg === '-h' || arg === '-v') {
      flags.set(arg === '-h' ? 'help' : 'version', true);
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`未知选项 ${arg}，请查看 --help。`);

    const equals = arg.indexOf('=');
    const key = arg.slice(2, equals < 0 ? undefined : equals);
    if (!key) throw new Error('长选项缺少名称，请使用 --名称 或 --名称=值。');
    if (booleanFlags.has(key)) {
      flags.set(key, true);
      continue;
    }
    let value: string | undefined;
    if (equals >= 0) value = arg.slice(equals + 1);
    else if (argv[index + 1] !== undefined && !argv[index + 1].startsWith('-')) value = argv[++index];
    if (valueFlags.has(key) && !value?.trim()) throw new Error(`选项 --${key} 缺少参数值。`);
    flags.set(key, value ?? true);
  }
  return { command, subcommand, positionals, flags: Object.fromEntries(flags) };
}

function isOutputFormat(value: unknown): value is CliOutputFormat {
  return outputFormats.some(format => format === value);
}

export function resolveOutputFormat(flags: Record<string, string | boolean>, fallback: CliOutputFormat = 'table'): CliOutputFormat {
  if (flags.json === true) return 'json';
  if (flags.format === undefined) return fallback;
  if (!isOutputFormat(flags.format)) throw new Error(`不支持的输出格式，--format 可选值：${outputFormats.join('、')}。`);
  return flags.format;
}

export function resolveCliConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.REPOCARE_CONFIG_PATH || join(homedir(), '.repocare', 'cli-config.json');
}

export function resolveDesktopBridgePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.REPOCARE_DESKTOP_BRIDGE_PATH?.trim() || join(homedir(), '.repocare', 'desktop-bridge.json');
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function readStoredConfig(env: NodeJS.ProcessEnv): CliLocalConfig | undefined {
  try {
    const path = resolveCliConfigPath(env);
    if (!lstatSync(/*turbopackIgnore: true*/ path, { throwIfNoEntry: false })?.isFile()) return;
    const data: Partial<Record<keyof CliLocalConfig, unknown>> | null = JSON.parse(
      readFileSync(/*turbopackIgnore: true*/ path, 'utf8'),
    );
    if (data?.schemaVersion !== 1) return;
    const { webUrl, updatedAt, token, defaultFormat } = data;
    if (typeof webUrl !== 'string' || !webUrl.trim() || typeof updatedAt !== 'string' || !Number.isFinite(Date.parse(updatedAt))) return;
    if (token !== undefined && typeof token !== 'string') return;
    if (defaultFormat !== undefined && !isOutputFormat(defaultFormat)) return;
    const config: CliLocalConfig = { schemaVersion: 1, webUrl, updatedAt };
    if (token !== undefined) config.token = token;
    if (defaultFormat !== undefined) config.defaultFormat = defaultFormat;
    return config;
  } catch {
    return undefined;
  }
}

export function readCliConfig(env: NodeJS.ProcessEnv = process.env): CliLocalConfig {
  return readStoredConfig(env) ?? {
    schemaVersion: 1, webUrl: env.REPOCARE_WEB_URL || defaultWebUrl, updatedAt: new Date(0).toISOString(),
  };
}

export function writeCliConfig(
  patch: Partial<Omit<CliLocalConfig, 'schemaVersion' | 'updatedAt'>>,
  env: NodeJS.ProcessEnv = process.env,
): { path: string; config: CliLocalConfig } {
  const path = resolveCliConfigPath(env);
  const existing = readCliConfig(env);
  const config: CliLocalConfig = {
    ...existing, ...patch, webUrl: patch.webUrl ?? existing.webUrl, schemaVersion: 1, updatedAt: new Date().toISOString(),
  };
  if (config.token === undefined) delete config.token;
  if (config.defaultFormat === undefined) delete config.defaultFormat;

  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.cli-config-${randomUUID()}.tmp`);
  const descriptor = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(descriptor, JSON.stringify(config, null, 2) + '\n', 'utf8');
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporary, path);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
  return { path, config };
}

export function clearCliAuth(env: NodeJS.ProcessEnv = process.env): string {
  return writeCliConfig({ token: undefined }, env).path;
}

function normalizeWebUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Web 工作台地址无效，请使用 http:// 或 https:// 开头的 --web-url。');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Web 工作台地址仅支持 http: 或 https: 协议。');
  if (url.username || url.password || url.search || url.hash) throw new Error('Web 工作台地址不能包含凭证、查询参数或片段。');
  return url.origin + url.pathname.replace(/\/+$/, '');
}

export function readActiveDesktopBridge(env: NodeJS.ProcessEnv = process.env): DesktopBridgeRecord | null {
  try {
    const path = resolveDesktopBridgePath(env);
    if (!lstatSync(/*turbopackIgnore: true*/ path, { throwIfNoEntry: false })?.isFile()) return null;
    const data: Partial<Record<keyof DesktopBridgeRecord, unknown>> | null = JSON.parse(
      readFileSync(/*turbopackIgnore: true*/ path, 'utf8'),
    );
    if (data?.schemaVersion !== 1) return null;
    const { pid, webUrl, owner, plainToken, tokenPrefix, startedAt, appVersion } = data;
    if (typeof pid !== 'number' || !isProcessAlive(pid)) return null;
    if (typeof webUrl !== 'string' || typeof owner !== 'string' || !owner.trim()) return null;
    if (typeof plainToken !== 'string' || !/^rc_cli_[a-f0-9]{48}$/i.test(plainToken)) return null;
    normalizeWebUrl(webUrl);
    return {
      schemaVersion: 1, pid, webUrl, owner, plainToken,
      tokenPrefix: typeof tokenPrefix === 'string' ? tokenPrefix : plainToken.slice(0, 15) + '...',
      startedAt: typeof startedAt === 'string' ? startedAt : '',
      appVersion: typeof appVersion === 'string' ? appVersion : '',
    };
  } catch {
    return null;
  }
}

/** 记录因旧 PID 复用导致连接失败的陈旧桌面桥接签名，后续自动回退至 cli-config 或默认端口 */
const staleDesktopBridgeKeys = new Set<string>();

function desktopBridgeSignature(bridgePath: string, record: DesktopBridgeRecord): string {
  return `${resolve(bridgePath)}::${record.pid}::${record.webUrl}::${record.plainToken}::${record.startedAt}`;
}

export function markDesktopBridgeStale(env: NodeJS.ProcessEnv = process.env, record?: DesktopBridgeRecord | null): void {
  const active = record ?? readActiveDesktopBridge(env);
  if (!active) return;
  staleDesktopBridgeKeys.add(desktopBridgeSignature(resolveDesktopBridgePath(env), active));
}

export function resolveWebEndpoint(
  flags: Record<string, string | boolean>,
  env: NodeJS.ProcessEnv = process.env,
  options?: { ignoreDesktop?: boolean },
): { webUrl: string; token?: string; source: 'flag' | 'env' | 'desktop' | 'config' | 'default'; desktopPid?: number } {
  const flagUrl = typeof flags['web-url'] === 'string' ? flags['web-url'].trim() : undefined;
  const flagToken = typeof flags.token === 'string' ? flags.token.trim() : undefined;
  const envUrl = env.REPOCARE_WEB_URL?.trim();
  const envToken = env.REPOCARE_TOKEN?.trim();
  const explicitSource = flagUrl || flagToken ? 'flag' : envUrl || envToken ? 'env' : undefined;
  // 独立 CLI 配置只探测显式指定的桌面桥接文件；已确认陈旧不可达的桥接自动跳过。
  if (!options?.ignoreDesktop && !explicitSource && (!env.REPOCARE_CONFIG_PATH || env.REPOCARE_DESKTOP_BRIDGE_PATH?.trim())) {
    const desktop = readActiveDesktopBridge(env);
    if (desktop && !staleDesktopBridgeKeys.has(desktopBridgeSignature(resolveDesktopBridgePath(env), desktop))) {
      return { webUrl: normalizeWebUrl(desktop.webUrl), token: desktop.plainToken, source: 'desktop', desktopPid: desktop.pid };
    }
  }
  const config = readStoredConfig(env);
  const webUrl = normalizeWebUrl(flagUrl || envUrl || config?.webUrl || defaultWebUrl);
  const token = flagToken || envToken || config?.token?.trim();
  const source = explicitSource ?? (config ? 'config' : 'default');
  return token ? { webUrl, token, source } : { webUrl, source };
}

export async function cliApiRequest<T>(
  path: string,
  init: { method?: 'GET' | 'POST'; body?: unknown; webUrl?: string; token?: string; requireToken?: boolean; timeoutMs?: number } = {},
  ctx?: Pick<CliCommandContext, 'env'>,
): Promise<T> {
  const flags: Record<string, string | boolean> = {};
  if (init.webUrl !== undefined) flags['web-url'] = init.webUrl;
  if (init.token !== undefined) flags.token = init.token;
  const env = ctx?.env;
  const endpoint = resolveWebEndpoint(flags, env);
  if (init.requireToken && !endpoint.token) {
    throw new Error('尚未配置 CLI 访问令牌，请先在工作台「设置 -> CLI 与终端联动」签发令牌并执行 repocare login --token <TOKEN>。');
  }
  if (!path.startsWith('/') || path.startsWith('//')) throw new Error('工作台 API 路径必须以单个 / 开头。');
  const body = JSON.stringify(init.body);
  const method = init.method ?? (body === undefined ? 'GET' : 'POST');
  const timeoutMs = init.timeoutMs ?? 15_000;
  const unreachable = '无法连接 RepoCare Web 服务，请检查服务是否已启动，以及 --web-url 地址是否正确。';

  async function sendTo(targetUrl: string, targetToken?: string): Promise<Response> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (targetToken) headers.Authorization = `Bearer ${targetToken}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(`${targetUrl}${path}`, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    });
  }

  let response: Response;
  try {
    response = await sendTo(endpoint.webUrl, endpoint.token);
  } catch {
    // 若命中的 desktop-bridge.json 因旧 PID 复用导致 ECONNREFUSED 或连接超时，自动标记失效并回退至 cli-config 或默认端口
    if (endpoint.source === 'desktop') {
      markDesktopBridgeStale(env);
      const fallback = resolveWebEndpoint(flags, env, { ignoreDesktop: true });
      const canRetryFallback = (!init.requireToken || Boolean(fallback.token))
        && (fallback.webUrl !== endpoint.webUrl || fallback.token !== endpoint.token);
      if (canRetryFallback) {
        try {
          response = await sendTo(fallback.webUrl, fallback.token);
        } catch {
          throw new Error(unreachable);
        }
      } else {
        throw new Error(unreachable);
      }
    } else {
      throw new Error(unreachable);
    }
  }
  if (!response.ok) {
    const data: unknown = await response.json().catch(() => undefined);
    const detail = data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' ? data.error : response.statusText;
    throw new Error(`RepoCare Web 请求失败（HTTP ${response.status}）${detail ? `：${detail}` : '。'}`);
  }
  if (response.status === 204 || response.status === 205) return undefined as T;
  try {
    return await response.json() as T;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('RepoCare Web 响应不是有效的 JSON。');
    throw new Error(unreachable);
  }
}

const reservedDevice = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/i;

export function assertSafeRelativeRepoPath(rawPath: string): string {
  const parts = rawPath.replace(/\\/g, '/').split('/').filter(part => part !== '.');
  if (!parts.length || parts.some(part => !part || part === '..' || /[<>:"|?*\p{Cc}]/u.test(part) || /[. ]$/.test(part) || reservedDevice.test(part))) {
    throw new Error('必须使用安全的仓库相对路径，不得包含盘符、空段、上级目录、控制字符或系统保留名称。');
  }
  if (parts.some(part => /^(?:\.git|git~1)$/i.test(part))) throw new Error('禁止写入 .git 目录。');
  return parts.join('/');
}

function assertInsideRoot(root: string, candidate: string): void {
  const path = relative(root, candidate);
  if (!path || isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)) throw new Error('写入目标超出仓库根目录。');
}

export function assertSafeTargetWrite(rootDir: string, relativePath: string): string {
  const safePath = assertSafeRelativeRepoPath(relativePath);
  const absoluteRoot = resolve(rootDir);
  if (!lstatSync(absoluteRoot, { throwIfNoEntry: false })?.isDirectory()) throw new Error('仓库根目录必须是真实目录，不能是符号链接。');
  const root = realpathSync(absoluteRoot);
  const target = resolve(root, safePath);
  assertInsideRoot(root, target);
  let current = root;
  for (const part of safePath.split('/')) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new Error('写入目标及其父目录不能是符号链接。');
    if (current === target ? !stat.isFile() : !stat.isDirectory()) throw new Error('写入目标必须是普通文件，且父路径必须是目录。');
    assertInsideRoot(root, realpathSync(current));
  }
  return target;
}

function normalizeGitRemote(remote: string | undefined): string | undefined {
  if (!remote || /\p{Cc}/u.test(remote) || /^[a-z]:/i.test(remote)) return;
  const scp = /^(?:[^@/:\s]+@)?([\w.-]+):([^/@:\\][^@:\\]*)$/.exec(remote);
  try {
    const url = new URL(scp ? `https://${scp[1]}/${scp[2]}` : remote);
    if (!url.hostname || !['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return;
    const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '');
    if (!path || path === '/') return;
    if (url.protocol === 'ssh:' && /^(github\.com|gitee\.com)(:22)?$/i.test(url.host)) {
      return `https://${url.hostname.toLowerCase()}${path}`;
    }
    return `${url.protocol}//${url.host}${path}`;
  } catch {
    return undefined;
  }
}

export function detectLocalGitMeta(cwd: string): { repoName: string; repoUrl?: string; branch?: string; commitSha?: string; rootDir: string } {
  function git(...args: string[]): string | undefined {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 3000 });
    return result.status === 0 ? result.stdout.trim() || undefined : undefined;
  }
  const topLevel = git('rev-parse', '--show-toplevel');
  const rootDir = resolve(topLevel || cwd);
  if (!topLevel) return { repoName: basename(rootDir) || rootDir, rootDir };
  const remote = git('config', '--get', 'remote.origin.url') ?? git('config', '--get', 'remote.upstream.url');
  const repoUrl = normalizeGitRemote(remote);
  return {
    rootDir, repoName: repoUrl ? basename(new URL(repoUrl).pathname) : basename(rootDir) || rootDir, repoUrl,
    branch: git('rev-parse', '--abbrev-ref', 'HEAD'), commitSha: git('rev-parse', 'HEAD'),
  };
}

export function createDefaultCliContext(): CliCommandContext {
  return { cwd: process.cwd(), env: process.env, stdout: console.log, stderr: console.error };
}
