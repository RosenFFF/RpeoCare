import { isUtf8 } from 'node:buffer';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { createTwoFilesPatch, formatPatch } from 'diff';
import ts from 'typescript';
import type { SecurityGuardFinding, SecurityGuardReport, StudioProjectFile } from '../../contracts/studio';
import type { LocalChangedFile, LocalWorkingTreeSnapshot, LocalWorkspaceState } from '../../contracts/zones';
import { tryParseGitRemoteUrl } from '../remote/url';
import { runSecurityGuard } from '../studio/security-guard';
import { parseScript } from '../studio/source-contract';

const maxFileBytes = 120 * 1024;
const previewLimit = 32 * 1024;
const unbornHead = '0'.repeat(40);
const windows = process.platform === 'win32';
const nullDevice = windows ? 'NUL' : '/dev/null';
const gitNames = windows ? ['git.exe', 'git.com', 'git.cmd', 'git.bat'] : ['git'];
const gitOutputLimit = 2 * 1024 * 1024;
const readOnlyGitTimeoutMs = 8_000;
const writeGitTimeoutMs = 30_000;
const writeGitCommands = new Set(['worktree', 'stash', 'commit', 'checkout', 'add', 'reset', 'rm', 'apply', 'gc', 'fsck']);

export class GitCommandError extends Error {
  readonly stderr: string;
  readonly exitCode?: number;
  readonly timedOut: boolean;
  readonly code?: string;

  constructor(
    message: string,
    details: { stderr?: string; exitCode?: number; timedOut?: boolean; code?: string } = {},
  ) {
    super(message);
    this.name = 'GitCommandError';
    this.stderr = details.stderr ?? '';
    this.exitCode = details.exitCode;
    this.timedOut = details.timedOut ?? false;
    this.code = details.code;
  }
}

function sanitizeGitStderr(raw: unknown): string {
  let text: string;
  if (Buffer.isBuffer(raw)) text = raw.toString('utf8');
  else if (raw instanceof Uint8Array) text = Buffer.from(raw).toString('utf8');
  else if (typeof raw === 'string') text = raw;
  else if (raw === undefined || raw === null) text = '';
  else text = String(raw);
  return text
    .replace(/([a-z][a-z\d+.-]*:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1***@')
    .replace(/ghp_[A-Za-z0-9_-]+/g, 'ghp_***')
    .replace(/sk-[A-Za-z0-9_-]+/g, 'sk-***')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

function normalizedLocalPath(path: string): string {
  let normalized: string;
  try { normalized = realpathSync.native(path); }
  catch { normalized = resolve(path); }
  return windows ? normalized.toLowerCase() : normalized;
}

/**
 * 为无远端 origin 的本机工作树构造确定性、无碰撞的虚拟仓库地址：
 * 1. 纯 ASCII 安全目录名且不全为 '-' 时，直接生成 https://github.com/local-workspace/<repoName>；
 * 2. 含中文或其他非 ASCII 字符时，对规范化路径（Windows 统一小写盘符与正斜杠）计算 SHA-256 前 8 位，
 *    拼接提取出的 ASCII 前缀（缺省为 'repo'），消除不同纯中文目录名全变成 '---' 的碰撞问题。
 */
export function buildLocalWorkspaceRepoUrl(repoName: string, rootPath?: string): string {
  const trimmedName = repoName.trim();
  if (
    trimmedName &&
    /^[A-Za-z0-9_.-]+$/.test(trimmedName) &&
    !/^-+$/.test(trimmedName) &&
    trimmedName !== '.' &&
    trimmedName !== '..'
  ) {
    return `https://github.com/local-workspace/${trimmedName}`;
  }
  const rawSource = (rootPath?.trim() || trimmedName || 'repo').replace(/\\/g, '/').replace(/\/+$/, '');
  const normalizedSource = rawSource.replace(/^([A-Z]):(?=\/|$)/, (_, drive: string) => `${drive.toLowerCase()}:`);
  const hash8 = createHash('sha256').update(normalizedSource, 'utf8').digest('hex').slice(0, 8);
  const asciiSegment = trimmedName
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  const cleanPrefix = asciiSegment && !/^[.-]+$/.test(asciiSegment)
    ? asciiSegment.slice(0, 48).replace(/-+$/g, '')
    : 'repo';
  return `https://github.com/local-workspace/${cleanPrefix}-${hash8}`;
}

function inside(root: string, target: string) {
  const path = relative(root, target);
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

function searchDirectories() {
  return (process.env.PATH ?? '').split(delimiter).map(entry => windows ? entry.replace(/^"|"$/g, '') : entry);
}

function repoCouldSupplyGit(root: string): boolean {
  const directories = searchDirectories();
  if (windows) directories.unshift(root, dirname(process.execPath));
  for (const entry of directories) {
    const directory = resolve(root, entry);
    try {
      if (!inside(root, directory) && (!lstatSync(directory, { throwIfNoEntry: false }) ||
        !inside(root, realpathSync(directory)))) continue;
      if (gitNames.some(name => lstatSync(join(directory, name), { throwIfNoEntry: false }))) return true;
    } catch { return true; }
  }
  return false;
}

function trustedGitExecutable(directories: string[], boundary: string) {
  const name = windows ? 'git.exe' : 'git';
  for (const directory of directories) {
    let executable: string;
    try {
      executable = realpathSync.native(join(directory, name));
      if (!lstatSync(executable).isFile()) continue;
      accessSync(executable, constants.X_OK);
    } catch { continue; }
    // 即使 PATH 目录在仓库外，其中的 git 也可能链接回不可信的工作树。
    if (inside(boundary, executable)) throw new Error('仓库可能提供同名 Git 程序，已停止读取。');
    return executable;
  }
  throw new Error('无法读取本地 Git 仓库，系统搜索路径中没有可用的 Git 程序。');
}

function gitContext(root: string, boundary = root) {
  if (repoCouldSupplyGit(boundary) || (boundary !== root && repoCouldSupplyGit(root))) {
    throw new Error('仓库可能提供同名 Git 程序，已停止读取。');
  }

  // 保留系统环境，清除可能重定向仓库、索引、配置和对象库的 Git 环境变量。
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !/^(?:GIT_|PATH$)/i.test(key))),
    NODE_ENV: process.env.NODE_ENV,
  };
  const trustedPath = searchDirectories().filter(isAbsolute).flatMap(entry => {
    try {
      const path = realpathSync.native(entry);
      return inside(boundary, entry) || inside(boundary, path) ? [] : [path];
    } catch { return []; }
  });
  const executable = trustedGitExecutable(trustedPath, boundary);
  Object.assign(env, {
    PATH: trustedPath.join(delimiter), LC_ALL: 'C', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_LITERAL_PATHSPECS: '1',
    NoDefaultCurrentDirectoryInExePath: '1',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: nullDevice,
    GIT_CONFIG_KEY_2: 'core.untrackedCache', GIT_CONFIG_VALUE_2: 'false',
  });
  // 明确指定的用户配置仍应生效，例如应用使用的隔离配置文件。
  for (const name of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }

  function timeoutFor(args: string[], timeoutMs?: number): number {
    if (timeoutMs !== undefined) return timeoutMs;
    return args.some(arg => writeGitCommands.has(arg)) ? writeGitTimeoutMs : readOnlyGitTimeoutMs;
  }

  function commandError(cause: unknown, stderr: unknown): GitCommandError {
    const error = cause as { status?: number | null; code?: string; stderr?: unknown };
    const code = typeof error.code === 'string' ? error.code : undefined;
    const safeStderr = sanitizeGitStderr(stderr ?? error.stderr);
    const exitCode = typeof error.status === 'number' ? error.status : undefined;
    if (code === 'ETIMEDOUT') {
      return new GitCommandError('执行 Git 命令超时，请检查仓库规模或锁状态。', {
        stderr: safeStderr, exitCode, timedOut: true, code,
      });
    }
    if (code === 'ENOBUFS') {
      return new GitCommandError('Git 输出超过 2 MiB，无法完整读取。', {
        stderr: safeStderr, exitCode, code,
      });
    }
    return new GitCommandError(
      safeStderr ? `Git 命令执行失败：${safeStderr}` : '无法读取本地 Git 仓库，请检查目录是否为 Git 工作树、权限及 Git 安装。',
      { stderr: safeStderr, exitCode, code },
    );
  }

  function git(args: string[], emptyExit?: number, input?: string, options?: { timeoutMs?: number }): Buffer {
    try {
      return execFileSync(/*turbopackIgnore: true*/ executable, ['-C', root, '--no-optional-locks', ...args], {
        shell: false, windowsHide: true, timeout: timeoutFor(args, options?.timeoutMs), maxBuffer: gitOutputLimit,
        cwd: dirname(process.execPath), env, input, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (cause) {
      const error = cause as { status?: number | null; code?: string; stderr?: unknown };
      if (emptyExit !== undefined && error.status === emptyExit && !error.code) return Buffer.alloc(0);
      throw commandError(cause, error.stderr);
    }
  }

  function gitAsync(
    args: string[],
    options?: { emptyExit?: number; input?: string; timeoutMs?: number },
  ): Promise<Buffer> {
    return new Promise((resolvePromise, rejectPromise) => {
      try {
        const child = execFile(/*turbopackIgnore: true*/ executable, ['-C', root, '--no-optional-locks', ...args], {
          shell: false, windowsHide: true, timeout: timeoutFor(args, options?.timeoutMs), maxBuffer: gitOutputLimit,
          cwd: dirname(process.execPath), env, encoding: 'buffer',
        }, (cause, stdout, stderr) => {
          const error = cause as ({ status?: number | null; code?: string; stderr?: unknown } | null);
          if (!error) {
            resolvePromise(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
            return;
          }
          if (options?.emptyExit !== undefined && error.status === options.emptyExit && !error.code) {
            resolvePromise(Buffer.alloc(0));
            return;
          }
          rejectPromise(commandError(error, stderr ?? error.stderr));
        });
        child.stdin?.end(options?.input);
      } catch (cause) {
        rejectPromise(commandError(cause, (cause as { stderr?: unknown }).stderr));
        return;
      }
    });
  }

  return { root, git, gitAsync };
}

export function resolveGitRepositoryRoot(directory: string): { rootPath: string; resolvedFromSubdir: boolean } {
  if (typeof directory !== 'string' || !directory || directory.includes('\0') ||
    !lstatSync(resolve(directory), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('无法读取本地 Git 仓库，请选择真实存在的工作树目录。');
  }
  const selected = realpathSync(resolve(directory));
  // 在首次调用 Git 前也排除候选仓库内的可执行文件，避免从子目录探测时信任仓库自带的 PATH 项。
  let boundary = selected;
  while (!lstatSync(join(boundary, '.git'), { throwIfNoEntry: false })) {
    const parent = dirname(boundary);
    if (parent === boundary) {
      boundary = selected;
      break;
    }
    boundary = parent;
  }
  if (dirname(boundary) === boundary) throw new Error('系统磁盘根目录不能作为工作树挂载。');
  const { git } = gitContext(selected, boundary);
  const top = git(['rev-parse', '--show-toplevel']).toString().replace(/\r?\n$/, '');
  const rootPath = realpathSync(top);
  if (dirname(rootPath) === rootPath) throw new Error('系统磁盘根目录不能作为工作树挂载。');
  if (!inside(rootPath, selected)) throw new Error('所选目录不在 Git 报告的工作树内。');
  const resolvedFromSubdir = relative(rootPath, selected) !== '';
  const home = homedir();
  if (resolvedFromSubdir && home && lstatSync(home, { throwIfNoEntry: false }) &&
    relative(rootPath, realpathSync(home)) === '') {
    throw new Error('不能从子目录自动挂载整个用户主目录，请直接选择项目的 Git 工作树。');
  }
  return { rootPath, resolvedFromSubdir };
}

export function openRepository(directory: string) {
  const { rootPath, resolvedFromSubdir } = resolveGitRepositoryRoot(directory);
  if (resolvedFromSubdir) throw new Error('请选择 Git 工作树的根目录。');
  return gitContext(rootPath);
}

type Repository = ReturnType<typeof openRepository>;
type Remote = LocalWorkingTreeSnapshot['remotes'][number];

function displayRemote(url: string) {
  // 未识别的平台也可能携带密码或查询令牌，不将这些字段带入工作区快照。
  if (/^[\w+.-]+:\/\//.test(url)) {
    try {
      const parsed = new URL(url);
      const sshUser = parsed.protocol === 'ssh:' && parsed.username === 'git' ? 'git@' : '';
      return `${parsed.protocol}//${sshUser}${parsed.host}${parsed.pathname}`;
    } catch { return '（无法解析的远端地址）'; }
  }
  if (/::/.test(url)) return '（自定义 Git 传输）';
  const address = url.split(/[?#]/, 1)[0];
  return address.startsWith('git@') ? address : address.replace(/^[^/@]+@/, '');
}

export function currentHead({ git }: Repository) {
  return git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], 1).toString().trim() || unbornHead;
}

export function repositoryInfo(repo: Repository) {
  const { root, git } = repo;
  const headSha = currentHead(repo);
  const branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], 1).toString().trim()
    || (headSha === unbornHead ? 'main' : 'HEAD');
  const remotes: Remote[] = [];
  const seen = new Set<string>();
  for (const line of git(['remote', '-v']).toString().split('\n')) {
    const match = /^([^\t]+)\t(.+) \((?:fetch|push)\)(?: \[[^\]]*\])?\r?$/.exec(line);
    if (!match) continue;
    const [, name, rawUrl] = match;
    const parsed = tryParseGitRemoteUrl(rawUrl);
    const url = displayRemote(rawUrl);
    const key = name + '\0' + url;
    if (!seen.has(key)) {
      seen.add(key);
      remotes.push({ name, url, normalizedUrl: parsed?.url, provider: parsed?.provider });
    }
  }
  const recognized = remotes.filter(remote => remote.normalizedUrl);
  const remote = recognized.find(item => item.name === 'origin') ?? recognized.find(item => item.name === 'upstream')
    ?? recognized[0];
  const repoName = basename(root) || root;
  const workspace = {
    rootPath: root, repoName, branch, headSha, source: 'mounted' as const,
    fullName: remote?.normalizedUrl ? new URL(remote.normalizedUrl).pathname.slice(1) : `local/${repoName}`,
    detectedRemoteName: remote?.name, detectedRemoteUrl: remote?.normalizedUrl, detectedProvider: remote?.provider,
  };
  return { workspace, remotes };
}

export function probeLocalGitDirectory(directory: string, options?: { allowSubdirectory?: boolean }):
  Omit<LocalWorkspaceState, 'updatedAt' | 'latestAuditRunId'> {
  const { rootPath, resolvedFromSubdir } = resolveGitRepositoryRoot(directory);
  if (resolvedFromSubdir && options?.allowSubdirectory === false) throw new Error('请选择 Git 工作树的根目录。');
  const { workspace } = repositoryInfo(gitContext(rootPath));
  return resolvedFromSubdir ? { ...workspace, resolvedFromSubdir: true } : workspace;
}

export function safePath(input: string) {
  if (typeof input !== 'string') throw new Error('文件路径必须是仓库内的安全相对路径。');
  const path = windows ? input.replace(/\\/g, '/') : input;
  if (!path || isAbsolute(path) || win32.isAbsolute(path) || /^[a-z]:/i.test(path) || /[\\\p{Cc}]/u.test(path) ||
    path.split('/').some(part => !part || part === '.' || part === '..' || /^(?:\.git|git~1)$/i.test(part) ||
      /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[\d¹²³]) *(?:\.|$)/i.test(part) ||
      (windows && /[<>:"|?*]|[. ]$/.test(part)))) {
    throw new Error('文件路径必须是仓库内的安全相对路径，不能访问 Git 元数据。');
  }
  return path;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : '无法读取文件。';
}

export function decodeText(bytes: Buffer) {
  if (bytes.includes(0) || !isUtf8(bytes)) throw new Error('二进制或非 UTF-8 文件无法桥接。');
  return bytes.toString('utf8');
}

export function locateFile(root: string, path: string) {
  let target = root;
  const parts = safePath(path).split('/');
  if (!lstatSync(root).isDirectory() || relative(root, realpathSync.native(root)) !== '') {
    throw new Error('工作树根目录已变化或包含路径别名。');
  }
  for (const [index, part] of parts.entries()) {
    target = join(target, part);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (index === parts.length - 1) return { target, stat };
    if (!stat.isDirectory() || relative(target, realpathSync.native(target)) !== '') throw new Error('父目录含符号链接或目录别名。');
  }
}

export function workingText(file: NonNullable<ReturnType<typeof locateFile>>, maxBytes = maxFileBytes) {
  const { target, stat } = file;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('读取大小上限必须为非负整数。');
  if (stat.isSymbolicLink() || relative(target, realpathSync.native(target)) !== '') throw new Error('文件是符号链接或路径别名。');
  if (!stat.isFile()) throw new Error('仅支持普通文件。');
  if (stat.size > maxBytes) {
    throw new Error(maxBytes === maxFileBytes ? '文件超过 120 KiB。' : '文件超过指定的读取大小上限。');
  }
  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size ||
      opened.ctimeMs !== stat.ctimeMs || opened.mtimeMs !== stat.mtimeMs ||
      relative(target, realpathSync.native(target)) !== '') throw new Error('文件在读取前发生变化。');
    const bytes = Buffer.alloc(opened.size);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, used);
      if (!count) break;
      used += count;
    }
    const end = fstatSync(fd);
    const current = lstatSync(target);
    if (used !== opened.size || end.size !== opened.size || end.ctimeMs !== opened.ctimeMs || end.mtimeMs !== opened.mtimeMs ||
      !current.isFile() || current.dev !== opened.dev || current.ino !== opened.ino ||
      current.size !== end.size || current.ctimeMs !== end.ctimeMs || current.mtimeMs !== end.mtimeMs ||
      relative(target, realpathSync.native(target)) !== '') {
      throw new Error('文件在读取期间发生变化，请刷新。');
    }
    return decodeText(bytes);
  } finally { closeSync(fd); }
}

type Change = Pick<LocalChangedFile, 'path' | 'kind' | 'previousPath' | 'staged' | 'unstaged' | 'skipReason'>;

function* pathBatches(paths: string[]) {
  // 分批传递字面路径，避免大型仓库的完整树输出及 Windows 命令行长度上限。
  let batch: string[] = [];
  let length = 0;
  for (const path of new Set(paths)) {
    if (batch.length && length + path.length > 12000) {
      yield batch;
      batch = [];
      length = 0;
    }
    batch.push(path);
    length += path.length + 3;
  }
  if (batch.length) yield batch;
}

export function workingStatus({ git }: Repository) {
  // 状态比较可能调用属性指定的过滤器。只查询配置键名，覆盖所有已配置的外部驱动。
  const keys = git(['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process|smudge|required)$'], 1);
  const drivers = [...new Set(keys.toString().split('\0').filter(Boolean))];
  if (drivers.some(key => /[=\r\n]/.test(key))) throw new Error('无法安全禁用仓库配置的文件过滤器。');
  const overrides = drivers
    .flatMap(key => ['-c', `${key}=${key.endsWith('.required') ? 'false' : ''}`]);
  const raw = git([...overrides, 'status', '--porcelain=v1', '-z', '-uall', '--branch', '--ahead-behind', '--find-renames',
    '--ignore-submodules=dirty']);
  if (!isUtf8(raw)) throw new Error('工作树包含无法安全识别的非 UTF-8 文件名。');
  const records = raw.toString().split('\0');
  const branch = records.shift() ?? '';
  const changes = new Map<string, Change>();
  for (let i = 0; i < records.length && records[i]; i++) {
    const row = records[i];
    const path = row.slice(3);
    const xy = row.slice(0, 2);
    const renamed = xy.includes('R');
    // 零字节格式先给出目标路径，然后用单独一项存放原路径，文件名本身可含空白。
    const previousPath = renamed || xy.includes('C') ? records[++i] : undefined;
    const kind = xy === '??' ? 'untracked' : renamed ? 'renamed' : xy.includes('D') ? 'deleted'
      : /[AC]/.test(xy) ? 'added' : 'modified';
    // 暂存删除后同名文件仍可作为未跟踪项出现，两项必须作为同一路径处理。
    if (changes.has(path)) {
      changes.set(path, { path, kind: 'modified', staged: true, unstaged: true, skipReason: '暂存区和工作树对同一路径有不同操作。' });
    } else {
      changes.set(path, { path, previousPath: renamed ? previousPath : undefined, kind,
        staged: xy[0] !== ' ' && xy[0] !== '?', unstaged: xy[1] !== ' ',
        skipReason: xy.includes('U') || xy === 'AA' || xy === 'DD' ? '请先解决合并冲突。' : undefined });
    }
  }
  // 在不支持符号链接的工作树中，链接的签出形式可能是装着目标路径的普通文本。
  const staged = [...changes.values()].filter(item => item.staged && !item.skipReason && item.kind !== 'deleted');
  for (const batch of pathBatches(staged.map(item => item.path))) {
    const index = git(['ls-files', '--stage', '-z', '--', ...batch]).toString();
    for (const row of index.split('\0')) {
      const tab = row.indexOf('\t');
      const item = changes.get(row.slice(tab + 1));
      if (item && /^(?:120000|160000) /.test(row)) item.skipReason = '暂存区记录的是符号链接或子模块。';
    }
  }
  return { changes: [...changes.values()], ahead: Number(/\bahead (\d+)/.exec(branch)?.[1] ?? 0),
    behind: Number(/\bbehind (\d+)/.exec(branch)?.[1] ?? 0) };
}

type HeadEntry = { mode: string; size: number; oid: string };

export function headEntries({ git }: Repository, head: string, paths: string[]) {
  const entries = new Map<string, HeadEntry>();
  if (head === unbornHead) return entries;
  for (const batch of pathBatches(paths)) {
    const rows = git(['ls-tree', '-l', '-z', head, '--', ...batch]).toString().split('\0');
    for (const row of rows) {
      const match = /^(\d+) \w+ ([\da-f]+) +(-|\d+)\t([\s\S]+)$/.exec(row);
      if (!row) continue;
      if (!match) throw new Error('无法解析 Git 基线文件信息。');
      entries.set(match[4], { mode: match[1], oid: match[2], size: Number(match[3]) });
    }
  }
  return entries;
}

export function baselineRestriction(entry?: HeadEntry) {
  if (entry && !/^100(?:644|755)$/.test(entry.mode)) return '基线不是普通文件，无法桥接符号链接或子模块。';
  if (entry && entry.size > maxFileBytes) return '基线文件超过 120 KiB。';
}

// 每批只读取指定提交中已核过类型和大小的对象，消费完该批即可释放内存。
export function* baselineBatches(repo: Repository, changes: Change[], entries: Map<string, HeadEntry>) {
  let start = 0;
  while (start < changes.length) {
    let end = start;
    let size = 0;
    const objects = new Map<string, HeadEntry>();
    for (; end < changes.length; end++) {
      const change = changes[end];
      const entry = entries.get(change.previousPath ?? change.path);
      if (!entry || baselineRestriction(entry) || objects.has(entry.oid)) continue;
      if (size + entry.size + 100 > 1024 * 1024) break;
      objects.set(entry.oid, entry);
      size += entry.size + 100;
    }
    const blobs = new Map<string, Buffer>();
    if (objects.size) {
      const raw = repo.git(['cat-file', '--batch'], undefined, [...objects.keys()].join('\n') + '\n');
      let offset = 0;
      for (const entry of objects.values()) {
        const newline = raw.indexOf(10, offset);
        if (newline < 0 || raw.toString('ascii', offset, newline) !== `${entry.oid} blob ${entry.size}` ||
          raw[newline + 1 + entry.size] !== 10) throw new Error('Git 基线对象不完整。');
        blobs.set(entry.oid, raw.subarray(newline + 1, newline + 1 + entry.size));
        offset = newline + 2 + entry.size;
      }
    }
    for (; start < end; start++) {
      const change = changes[start];
      const entry = entries.get(change.previousPath ?? change.path);
      yield { change, entry, blob: entry && blobs.get(entry.oid) };
    }
  }
}

function makeDiff(beforePath: string, afterPath: string, before: string, after: string) {
  if (before === after && beforePath.startsWith('a/') && afterPath.startsWith('b/') && beforePath.slice(2) !== afterPath.slice(2)) {
    return formatPatch({ oldFileName: beforePath, newFileName: afterPath, oldHeader: undefined, newHeader: undefined,
      isGit: true, isRename: true, hunks: [] });
  }
  const diff = createTwoFilesPatch(beforePath, afterPath, before, after, undefined, undefined, { timeout: 750 });
  if (diff === undefined) throw new Error('文件差异计算超时。');
  return diff;
}

function bridgeRestriction(change: Change) {
  if (change.skipReason) return change.skipReason;
  if (change.kind === 'deleted') return '文件已删除，当前文件草稿不支持删除操作。';
  if (change.kind === 'renamed') return '文件已重命名，当前文件草稿不支持移动路径。';
}

const unchangedText = '工作树正文与基线相同，文件草稿无法表达此变更。';

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function inferTreeLanguage(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (/\.[cm]?tsx?$/.test(lower)) return 'typescript';
  if (/\.[cm]?jsx?$/.test(lower)) return 'javascript';
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.go')) return 'go';
  if (lower.endsWith('.rs')) return 'rust';
  if (lower.endsWith('.vue')) return 'vue';
  if (lower.endsWith('.svelte')) return 'svelte';
  if (lower.endsWith('.java')) return 'java';
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) return 'markdown';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.toml')) return 'toml';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml';
  if (lower.endsWith('.css')) return 'css';
  return 'text';
}

function stripScriptComments(content: string): string {
  // 剥离单行与块级注释以识别仅出现在注释反引号中的示例路径，避免误扣引用完整率分。
  return content
    .replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function parseDiffLineStats(diff: string): {
  addedLines: number[];
  additions: number;
  deletions: number;
} {
  const addedSet = new Set<number>();
  let additions = 0;
  let deletions = 0;
  let newLine = 0;
  let inHunk = false;
  for (const rawLine of diff.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const hunkMatch = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunkMatch) {
      newLine = Number(hunkMatch[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('\\')) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      addedSet.add(newLine);
      additions += 1;
      newLine += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions += 1;
    } else if (line.startsWith(' ')) {
      newLine += 1;
    } else if (line.startsWith('diff --git ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
      inHunk = false;
    }
  }
  return {
    addedLines: [...addedSet].sort((a, b) => a - b),
    additions,
    deletions,
  };
}

export function parseAddedLineNumbersFromUnifiedDiff(diff: string): number[] {
  return parseDiffLineStats(diff).addedLines;
}

function highestSeverity(findings: SecurityGuardFinding[]): 'high' | 'medium' | 'low' | 'clean' {
  if (findings.some(item => item.severity === 'high')) return 'high';
  if (findings.some(item => item.severity === 'medium')) return 'medium';
  if (findings.some(item => item.severity === 'low')) return 'low';
  return 'clean';
}

function recomputeGuardScore(findings: SecurityGuardFinding[], referencedPaths: SecurityGuardReport['referencedPaths']) {
  const verifiedReferenceRate = referencedPaths.length
    ? Number((referencedPaths.filter(item => item.verified).length / referencedPaths.length).toFixed(2))
    : 1;
  const weights = { high: 22, medium: 10, low: 4 } as const;
  const penalty = findings.reduce((sum, item) => sum + weights[item.severity], 0)
    + Math.round((1 - verifiedReferenceRate) * 20);
  return {
    verifiedReferenceRate,
    score: Math.max(0, 100 - penalty),
  };
}

function securityReport(root: string, path: string, content: string): SecurityGuardReport {
  const language = /\.[cm]?tsx?$/i.test(path) ? 'typescript' : /\.[cm]?jsx?$/i.test(path) ? 'javascript' : 'text';
  const file: StudioProjectFile = { path, content, language, size: Buffer.byteLength(content) };
  const sources = [file];
  let report = runSecurityGuard(content, sources);
  // 护栏最多提取十六个路径；按需核实引用，避免把仅未选中的文件当作不存在。
  for (const ref of report.referencedPaths) {
    if (ref.verified) continue;
    try {
      const located = locateFile(root, ref.path);
      if (located) sources.push({ path: ref.path, language: 'text', size: located.stat.size, content: workingText(located) });
    } catch { /* 不可安全读取的路径保留为未核验。 */ }
  }
  if (sources.length > 1) report = runSecurityGuard(content, sources);

  if (language !== 'text' && report.referencedPaths.some(ref => !ref.verified)) {
    const codeOnly = stripScriptComments(content);
    const filteredRefs = report.referencedPaths.filter(ref => ref.verified || codeOnly.includes(ref.path));
    if (filteredRefs.length !== report.referencedPaths.length) {
      const recalculated = recomputeGuardScore(report.findings, filteredRefs);
      report = {
        ...report,
        referencedPaths: filteredRefs,
        verifiedReferenceRate: recalculated.verifiedReferenceRate,
        score: recalculated.score,
      };
    }
  }

  if (language === 'text') return report;

  // 复用语法树识别跨行书写或直接调用的动态函数构造器，沿用护栏的风险等级与定位方式。
  const source = parseScript(file);
  const seen = new Set(report.findings.filter(item => item.rule === 'CODE_EXECUTION_RISK').map(item => item.line));
  const nodes: ts.Node[] = [source];
  while (nodes.length && seen.size < 5) {
    const node = nodes.pop()!;
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && ts.isIdentifier(node.expression) &&
      node.expression.text === 'Function') {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
      if (!seen.has(line)) {
        seen.add(line);
        report.findings.push({ id: `dynamic-function-${line}`, rule: 'CODE_EXECUTION_RISK', severity: 'high',
          filePath: path, line, linePreview: `L${line}: ${node.getText(source).slice(0, 120)}`,
          message: '检测到动态函数构造调用。', suggestion: '使用静态函数或结构化解析处理输入。' });
        report.passed = false;
        report.score = Math.max(0, report.score - 22);
      }
    }
    ts.forEachChild(node, child => { nodes.push(child); });
  }
  return report;
}

export function analyzeLocalFileDiff(
  root: string,
  path: string,
  content: string,
  diff: string,
  allAdded = false,
): {
  security: SecurityGuardReport;
  addedLines: number[];
  diffNewFindingCount: number;
  legacyFindingCount: number;
  additions: number;
  deletions: number;
  riskSummary: NonNullable<LocalChangedFile['riskSummary']>;
} {
  const parsedDiff = parseDiffLineStats(diff);
  const addedLines = allAdded && content.length > 0 && parsedDiff.addedLines.length === 0
    ? Array.from({ length: content.split('\n').length }, (_, idx) => idx + 1)
    : parsedDiff.addedLines;
  const addedSet = new Set(addedLines);
  const baseReport = securityReport(root, path, content);
  const findings: SecurityGuardFinding[] = baseReport.findings.map(finding => ({
    ...finding,
    diffScope: allAdded || finding.line === undefined || addedSet.has(finding.line) ? 'added' : 'legacy',
  }));
  const diffFindings = findings.filter(item => item.diffScope === 'added');
  const legacyFindings = findings.filter(item => item.diffScope === 'legacy');
  const passed = !diffFindings.some(item => item.severity === 'high');
  const security: SecurityGuardReport = {
    ...baseReport,
    passed,
    findings,
  };
  return {
    security,
    addedLines,
    diffNewFindingCount: diffFindings.length,
    legacyFindingCount: legacyFindings.length,
    additions: parsedDiff.additions,
    deletions: parsedDiff.deletions,
    riskSummary: {
      diffNewCount: diffFindings.length,
      legacyCount: legacyFindings.length,
      highestDiffSeverity: highestSeverity(diffFindings),
      highestOverallSeverity: highestSeverity(findings),
      score: security.score,
    },
  };
}

function readSubDiffs(repo: Repository, change: Change, fullDiff: string): { stagedDiff?: string; unstagedDiff?: string } {
  let stagedDiff: string | undefined;
  let unstagedDiff: string | undefined;
  if (change.staged) {
    try {
      const bytes = repo.git(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--', change.path], 1);
      if (bytes.length && isUtf8(bytes)) stagedDiff = bytes.toString('utf8');
    } catch { /* 子差异获取失败不影响主差异展示 */ }
  }
  if (change.unstaged) {
    if (change.kind === 'untracked') {
      unstagedDiff = fullDiff;
    } else {
      try {
        const bytes = repo.git(['diff', '--no-ext-diff', '--no-textconv', '--', change.path], 1);
        if (bytes.length && isUtf8(bytes)) unstagedDiff = bytes.toString('utf8');
      } catch { /* 子差异获取失败不影响主差异展示 */ }
    }
  }
  return { stagedDiff, unstagedDiff };
}

export function readLocalFileForBridge(rootPath: string, relativePath: string): {
  beforeContent: string;
  afterContent: string;
  diff: string;
  stagedDiff?: string;
  unstagedDiff?: string;
  addedLines: number[];
  security: SecurityGuardReport;
  diffNewFindingCount: number;
  legacyFindingCount: number;
  afterSha256: string;
} {
  const path = safePath(relativePath);
  const repo = openRepository(rootPath);
  const change = workingStatus(repo).changes.find(item => item.path === path);
  if (!change) throw new Error('请选择工作树中的变更文件。');
  const restriction = bridgeRestriction(change);
  if (restriction) throw new Error(restriction);
  const file = locateFile(repo.root, path);
  if (!file) throw new Error('工作树文件已不存在。');
  const afterContent = workingText(file);
  const head = currentHead(repo);
  const entry = headEntries(repo, head, [path]).get(path);
  const baselineIssue = baselineRestriction(entry);
  if (baselineIssue) throw new Error(baselineIssue);
  let beforeContent = '';
  if (entry) {
    const bytes = repo.git(['show', '--no-ext-diff', '--no-textconv', `HEAD:${path}`]);
    const hash = createHash(entry.oid.length === 64 ? 'sha256' : 'sha1');
    if (entry.size !== bytes.length || hash.update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== entry.oid) {
      throw new Error('基线文件在读取期间发生变化。');
    }
    beforeContent = decodeText(bytes);
    if (beforeContent === afterContent) throw new Error(unchangedText);
  }
  const diff = makeDiff(entry ? `a/${path}` : '/dev/null', `b/${path}`, beforeContent, afterContent);
  const analysis = analyzeLocalFileDiff(repo.root, path, afterContent, diff, !entry);
  const { stagedDiff, unstagedDiff } = readSubDiffs(repo, change, diff);
  return {
    beforeContent,
    afterContent,
    diff,
    stagedDiff,
    unstagedDiff,
    addedLines: analysis.addedLines,
    security: analysis.security,
    diffNewFindingCount: analysis.diffNewFindingCount,
    legacyFindingCount: analysis.legacyFindingCount,
    afterSha256: sha256Text(afterContent),
  };
}

export function inspectLocalWorkingTree(
  workspace: LocalWorkspaceState,
  options?: { focusPath?: string; repo?: Repository },
): LocalWorkingTreeSnapshot {
  const repo = options?.repo && normalizedLocalPath(options.repo.root) === normalizedLocalPath(workspace.rootPath)
    ? options.repo
    : openRepository(workspace.rootPath);
  const info = repositoryInfo(repo);
  const { changes, ahead, behind } = workingStatus(repo);
  const paths = changes.flatMap(change => {
    try { return [safePath(change.previousPath ?? change.path)]; } catch { return []; }
  });
  const entries = headEntries(repo, info.workspace.headSha, paths);
  const files: LocalChangedFile[] = [];
  const warnings: string[] = [];
  let diffPreview = '';
  let diffTruncated = false;
  const focusPath = options?.focusPath === undefined ? undefined : safePath(options.focusPath);
  let focusedFile: LocalWorkingTreeSnapshot['focusedFile'];
  let expectedFocus: { path: string; before: string; after: string } | undefined;
  for (const { change, entry, blob } of baselineBatches(repo, changes, entries)) {
    const { path, kind, previousPath, staged, unstaged } = change;
    const result: LocalChangedFile = { path, previousPath, kind, staged, unstaged, size: 0, bridgeable: false };
    try {
      const oldPath = safePath(previousPath ?? path);
      const present = kind === 'deleted' ? undefined : locateFile(repo.root, path);
      result.size = present?.stat.size ?? 0;
      if (!present && kind !== 'deleted') throw new Error('工作树文件已不存在。');
      const baselineIssue = baselineRestriction(entry);
      if (baselineIssue) throw new Error(baselineIssue);
      const after = present ? workingText(present) : '';
      const before = blob ? decodeText(blob) : '';
      result.skipReason = bridgeRestriction(change) ?? (entry && before === after ? unchangedText : undefined);
      const fullDiff = (present || entry)
        ? makeDiff(entry ? `a/${oldPath}` : '/dev/null', present ? `b/${path}` : '/dev/null', before, after)
        : '';
      if (fullDiff) {
        if (present) {
          const analysis = analyzeLocalFileDiff(repo.root, path, after, fullDiff, !entry);
          result.additions = analysis.additions;
          result.deletions = analysis.deletions;
          result.riskSummary = analysis.riskSummary;
          if (focusPath === path && result.skipReason) {
            const sub = readSubDiffs(repo, change, fullDiff);
            focusedFile = {
              path,
              beforeContent: before,
              afterContent: after,
              diff: fullDiff,
              stagedDiff: sub.stagedDiff,
              unstagedDiff: sub.unstagedDiff,
              addedLines: analysis.addedLines,
              security: analysis.security,
              diffNewFindingCount: analysis.diffNewFindingCount,
              legacyFindingCount: analysis.legacyFindingCount,
              afterSha256: sha256Text(after),
            };
          }
        } else {
          const stats = parseDiffLineStats(fullDiff);
          result.additions = stats.additions;
          result.deletions = stats.deletions;
          if (focusPath === path && result.skipReason) {
            focusedFile = {
              path,
              beforeContent: before,
              afterContent: after,
              diff: fullDiff,
              addedLines: [],
              security: securityReport(repo.root, path, after),
              diffNewFindingCount: 0,
              legacyFindingCount: 0,
              afterSha256: sha256Text(after),
            };
          }
        }
        if (diffPreview.length < previewLimit) {
          const remaining = previewLimit - diffPreview.length;
          diffPreview += fullDiff.slice(0, remaining);
          diffTruncated ||= fullDiff.length > remaining;
        } else {
          diffTruncated = true;
        }
      }
      result.bridgeable = !result.skipReason;
      if (result.bridgeable && (focusPath === path || (focusPath === undefined && !expectedFocus))) {
        expectedFocus = { path, before, after };
      }
    } catch (error) { result.skipReason = errorMessage(error); }
    files.push(result);
  }

  if (expectedFocus) {
    const { path, before, after } = expectedFocus;
    const detail = readLocalFileForBridge(repo.root, path);
    if (detail.beforeContent !== before || detail.afterContent !== after) throw new Error('选中的文件已变化，请刷新工作树。');
    focusedFile = { path, ...detail };
  } else if (focusPath !== undefined && !focusedFile) {
    warnings.push(files.find(file => file.path === focusPath)?.skipReason ?? '选中的文件不在当前工作树变更中。');
  }
  if (currentHead(repo) !== info.workspace.headSha) throw new Error('读取期间提交已变化，请刷新工作树。');
  return {
    workspace: { ...workspace, ...info.workspace }, isGitRepo: true, clean: !files.length, ahead, behind,
    remotes: info.remotes, files, diffPreview, diffTruncated, focusedFile, warnings, inspectedAt: new Date().toISOString(),
  };
}

function isStudioIndexablePath(path: string): boolean {
  return !/(^|\/)(?:node_modules|\.next|dist|build|coverage|target|vendor|\.venv|__pycache__)(?:\/|$)/i.test(path)
    && (inferTreeLanguage(path) !== 'text' || /\.(?:rb|php|cs|cpp|c|h|hpp|swift|kt)$/i.test(path) || /(^|\/)go\.mod$/.test(path));
}

export function listSafeWorkingTreeFiles(
  localPath: string,
  options?: { maxFiles?: number; maxBytes?: number },
): StudioProjectFile[] {
  const maxFiles = options?.maxFiles ?? 160;
  const maxBytes = options?.maxBytes ?? 96 * 1024;
  const { root, git } = openRepository(localPath);
  const output = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  const paths = [...new Set(output.toString('utf8').split('\0').filter(isStudioIndexablePath))].sort();
  const files: StudioProjectFile[] = [];
  for (const path of paths) {
    if (files.length >= maxFiles) break;
    try {
      const located = locateFile(root, path);
      if (!located) continue;
      const content = workingText(located, maxBytes);
      files.push({ path, language: inferTreeLanguage(path), size: located.stat.size, content });
    } catch {
      // 跳过超限、非文本、符号链接及并发变动的文件。
    }
  }
  return files;
}

export function readSafeWorkingTreeFile(
  localPath: string,
  targetPath: string,
  maxBytes = maxFileBytes,
): StudioProjectFile | null {
  const path = safePath(targetPath);
  if (!isStudioIndexablePath(path)) return null;
  const { root, git } = openRepository(localPath);
  const entries = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', path]);
  if (!entries.toString('utf8').split('\0').includes(path)) return null;
  const located = locateFile(root, path);
  if (!located) return null;
  const content = workingText(located, maxBytes);
  return { path, language: inferTreeLanguage(path), size: located.stat.size, content };
}
