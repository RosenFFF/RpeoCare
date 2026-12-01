import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveDesktopBridgePath } from '../src/cli/context';
import type { DesktopBridgeRecord, DesktopImportRepoResult } from '../src/contracts/desktop';
import { authenticateCliBearer, issueCliToken, listCliTokens, revokeCliToken } from '../src/server/cli/store';
import { accountSession, authDb, hash } from '../src/server/github/connection';
import { connectLocalDirectory } from '../src/server/local/bridge-service';
import { workbenchTransaction } from '../src/server/workbench/store';

const desktopTokenLabel = 'RepoCare Desktop 本机自动桥接';
const uuidV4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export function resolveDesktopStatePaths(env: NodeJS.ProcessEnv = process.env) {
  const bridgePath = resolveDesktopBridgePath(env);
  const ownerPath = env.REPOCARE_DESKTOP_OWNER_PATH?.trim() || join(dirname(bridgePath), 'desktop-owner.json');
  return { bridgePath, ownerPath };
}

function writePrivateJson(path: string, value: unknown) {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.desktop-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function tableExists(database: ReturnType<typeof authDb>, tableName: string): boolean {
  return Boolean(
    database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  );
}

/**
 * 检测给定的工作区 UUID 是否已被 GitHub 或邮箱注册账户绑定占用。
 * 一旦占用，未登录态不可继续复用该 UUID 作为匿名会话。
 */
export function isOwnerClaimedByAccount(candidateOwner: string): boolean {
  if (!uuidV4.test(candidateOwner)) return false;
  const database = authDb();
  if (
    tableExists(database, 'github_accounts') &&
    database.prepare('SELECT 1 FROM github_accounts WHERE owner = ?').get(candidateOwner)
  ) {
    return true;
  }
  if (
    tableExists(database, 'email_accounts') &&
    database.prepare('SELECT 1 FROM email_accounts WHERE owner = ?').get(candidateOwner)
  ) {
    return true;
  }
  return false;
}

/**
 * 解析窗口中的 repocare_login 会话令牌，返回真实账户的 accountOwner。
 * 优先查询统一的 login_sessions 表，并向后兼容独立的 github_sessions / email_sessions 表。
 */
export function resolveLoginSessionOwner(loginToken?: string): string | undefined {
  const trimmed = loginToken?.trim();
  if (!trimmed || !/^[a-f0-9]{64}$/i.test(trimmed)) return undefined;
  const normalized = trimmed.toLowerCase();
  const fromUnified = accountSession(normalized);
  if (fromUnified && uuidV4.test(fromUnified)) return fromUnified;

  const database = authDb();
  const tokenHash = hash(normalized);
  const now = Date.now();
  for (const table of ['github_sessions', 'email_sessions'] as const) {
    if (!tableExists(database, table)) continue;
    const row = database
      .prepare(`SELECT owner FROM ${table} WHERE hash = ? AND expires > ?`)
      .get(tokenHash, now) as { owner?: string } | undefined;
    if (row?.owner && uuidV4.test(row.owner)) return row.owner;
  }
  return undefined;
}

function generateUnclaimedAnonymousOwner(): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = randomUUID();
    if (!isOwnerClaimedByAccount(candidate)) return candidate;
  }
  return randomUUID();
}

function readOrCreateAnonymousOwner(path: string): { owner: string; rotated: boolean } {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) {
    const owner = generateUnclaimedAnonymousOwner();
    writePrivateJson(path, { owner });
    return { owner, rotated: false };
  }
  if (!stat.isFile()) throw new Error('桌面身份文件必须是普通文件。');
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof stored?.owner !== 'string' || !uuidV4.test(stored.owner)) {
    throw new Error('桌面身份文件缺少有效的 v4 UUID。');
  }
  if (isOwnerClaimedByAccount(stored.owner)) {
    const nextOwner = generateUnclaimedAnonymousOwner();
    writePrivateJson(path, { owner: nextOwner });
    return { owner: nextOwner, rotated: true };
  }
  return { owner: stored.owner, rotated: false };
}

/**
 * 解析桌面端当前应当生效的工作区身份：
 * - 若传入的 repocare_login 令牌有效，直接对齐至已登录账号的 accountOwner；
 * - 若未登录或已登出，读取 desktop-owner.json；若该匿名 UUID 已被注册账号领养占用，自动轮换生成全新匿名 UUID。
 */
export function resolveDesktopSessionOwner(params: {
  loginToken?: string;
  env?: NodeJS.ProcessEnv;
} = {}): {
  owner: string;
  authenticated: boolean;
  rotatedAnonymous: boolean;
} {
  const { bridgePath, ownerPath } = resolveDesktopStatePaths(params.env);
  if (resolve(bridgePath) === resolve(ownerPath)) {
    throw new Error('桌面身份与桥接记录需要独立的文件。');
  }
  const accountOwner = resolveLoginSessionOwner(params.loginToken);
  if (accountOwner) {
    return { owner: accountOwner, authenticated: true, rotatedAnonymous: false };
  }
  const anonymous = readOrCreateAnonymousOwner(ownerPath);
  return { owner: anonymous.owner, authenticated: false, rotatedAnonymous: anonymous.rotated };
}

function validatePid(pid: number): number {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('桌面进程 PID 必须是正整数。');
  return pid;
}

function revokeDesktopTokensForOwner(owner: string) {
  for (const token of listCliTokens(owner)) {
    if (token.label === desktopTokenLabel && !token.revokedAt) {
      revokeCliToken(owner, token.id);
    }
  }
}

function readExistingBridgeRecord(bridgePath: string): DesktopBridgeRecord | null {
  if (!lstatSync(bridgePath, { throwIfNoEntry: false })?.isFile()) return null;
  try {
    const parsed = JSON.parse(readFileSync(bridgePath, 'utf8')) as Partial<DesktopBridgeRecord>;
    if (
      parsed?.schemaVersion === 1 &&
      typeof parsed.pid === 'number' &&
      typeof parsed.webUrl === 'string' &&
      typeof parsed.owner === 'string' &&
      uuidV4.test(parsed.owner) &&
      typeof parsed.plainToken === 'string' &&
      typeof parsed.tokenPrefix === 'string' &&
      typeof parsed.startedAt === 'string' &&
      typeof parsed.appVersion === 'string'
    ) {
      return parsed as DesktopBridgeRecord;
    }
  } catch {
    // 忽略损坏的旧桥接文件并重新签发
  }
  return null;
}

function issueBridgeRecord(params: {
  bridgePath: string;
  owner: string;
  pid: number;
  webUrl: string;
  appVersion?: string;
}): DesktopBridgeRecord {
  const existing = readExistingBridgeRecord(params.bridgePath);
  if (existing && existing.pid === params.pid && existing.owner !== params.owner) {
    revokeDesktopTokensForOwner(existing.owner);
  }
  revokeDesktopTokensForOwner(params.owner);
  const { plainToken, token } = issueCliToken(params.owner, {
    label: desktopTokenLabel,
    scopes: ['read', 'sync'],
    expiresInDays: 30,
  });
  const record: DesktopBridgeRecord = {
    schemaVersion: 1,
    pid: params.pid,
    webUrl: params.webUrl,
    owner: params.owner,
    plainToken,
    tokenPrefix: token.tokenPrefix,
    startedAt: new Date().toISOString(),
    appVersion: params.appVersion ?? '0.4.0',
  };
  writePrivateJson(params.bridgePath, record);
  return record;
}

export function ensureDesktopBridge(params: {
  webUrl: string;
  pid: number;
  appVersion?: string;
  loginToken?: string;
  env?: NodeJS.ProcessEnv;
}): DesktopBridgeRecord {
  const { bridgePath, ownerPath } = resolveDesktopStatePaths(params.env);
  if (resolve(bridgePath) === resolve(ownerPath)) throw new Error('桌面身份与桥接记录需要独立的文件。');
  const pid = validatePid(params.pid);
  // 与退出清理共用写锁，旧进程退出时不能删掉新进程刚发布的记录。
  return workbenchTransaction(() => {
    const { owner } = resolveDesktopSessionOwner({ loginToken: params.loginToken, env: params.env });
    return issueBridgeRecord({
      bridgePath,
      owner,
      pid,
      webUrl: params.webUrl,
      appVersion: params.appVersion,
    });
  });
}

/**
 * 动态同步桌面窗口会话与本地 CLI 桥接文件：
 * 若有效 owner 未发生变化且现有桥接令牌仍有效，直接复用现有记录；否则自动吊销旧令牌并重签 desktop-bridge.json。
 */
export function syncDesktopBridgeSession(params: {
  webUrl: string;
  pid: number;
  appVersion?: string;
  loginToken?: string;
  env?: NodeJS.ProcessEnv;
}): {
  record: DesktopBridgeRecord;
  authenticated: boolean;
  rotatedAnonymous: boolean;
  reissued: boolean;
} {
  const { bridgePath, ownerPath } = resolveDesktopStatePaths(params.env);
  if (resolve(bridgePath) === resolve(ownerPath)) throw new Error('桌面身份与桥接记录需要独立的文件。');
  const pid = validatePid(params.pid);
  return workbenchTransaction(() => {
    const resolved = resolveDesktopSessionOwner({ loginToken: params.loginToken, env: params.env });
    const existing = readExistingBridgeRecord(bridgePath);
    if (
      existing &&
      existing.pid === pid &&
      existing.webUrl === params.webUrl &&
      existing.owner === resolved.owner &&
      authenticateCliBearer(`Bearer ${existing.plainToken}`)?.owner === resolved.owner
    ) {
      return {
        record: existing,
        authenticated: resolved.authenticated,
        rotatedAnonymous: resolved.rotatedAnonymous,
        reissued: false,
      };
    }
    const record = issueBridgeRecord({
      bridgePath,
      owner: resolved.owner,
      pid,
      webUrl: params.webUrl,
      appVersion: params.appVersion,
    });
    return {
      record,
      authenticated: resolved.authenticated,
      rotatedAnonymous: resolved.rotatedAnonymous,
      reissued: true,
    };
  });
}

export function cleanupDesktopBridge(expectedPid?: number, env: NodeJS.ProcessEnv = process.env): boolean {
  const { bridgePath } = resolveDesktopStatePaths(env);
  if (!lstatSync(bridgePath, { throwIfNoEntry: false })) return false;
  return workbenchTransaction(() => {
    if (!lstatSync(bridgePath, { throwIfNoEntry: false })?.isFile()) return false;
    if (expectedPid !== undefined) {
      try {
        if (JSON.parse(readFileSync(bridgePath, 'utf8'))?.pid !== expectedPid) return false;
      } catch (error) {
        if (error instanceof SyntaxError) return false;
        throw error;
      }
    }
    unlinkSync(bridgePath);
    return true;
  });
}

/**
 * 为无远端 origin 的本地 Git 目录生成稳定的虚拟仓库 URL：
 * - 合法 ASCII 仓库名（且不全为 '-' 或 '.'）直接保留；
 * - 中文或含特殊字符目录名拼接规范化 rootPath 的 SHA-256 前 8 位，彻底杜绝退化为 '----' 引发跨目录碰撞。
 */
export function buildLocalWorkspaceRepoUrl(repoName: string, rootPath: string): string {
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
  const normalizedRoot = resolve(rootPath).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  const pathDigest = createHash('sha256').update(normalizedRoot).digest('hex').slice(0, 8);
  const asciiPrefix = trimmedName
    .replace(/[^A-Za-z0-9_.-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  const slug = asciiPrefix ? `${asciiPrefix}-${pathDigest}` : `repo-${pathDigest}`;
  return `https://github.com/local-workspace/${slug}`;
}

export async function importLocalRepositoryToDesktop(params: {
  owner: string;
  directory: string;
}): Promise<DesktopImportRepoResult> {
  // 与工作台共用本机挂载入口，在审计和写库前由 Git 确认工作树根目录。
  const { workspace, auditRunId, importedFiles } = await connectLocalDirectory(params.owner, params.directory);
  const { rootPath, repoName, detectedRemoteUrl, branch, headSha } = workspace;
  const repoUrl = detectedRemoteUrl ?? buildLocalWorkspaceRepoUrl(repoName, rootPath);
  return {
    canceled: false,
    directory: rootPath,
    repoName,
    repoUrl,
    branch,
    commitSha: headSha,
    auditRunId,
    importedFiles,
  };
}

function required(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Error(`缺少参数 --${name}。`);
  return value;
}

async function runCommand([action, ...args]: string[]) {
  const string = { type: 'string' } as const;
  switch (action) {
    case 'init-bridge': {
      const { values } = parseArgs({
        args,
        options: { 'web-url': string, pid: string, version: string, 'login-token': string },
      });
      return ensureDesktopBridge({
        webUrl: required(values['web-url'], 'web-url'),
        pid: Number(required(values.pid, 'pid')),
        appVersion: values.version,
        loginToken: values['login-token'],
      });
    }
    case 'sync-session': {
      const { values } = parseArgs({
        args,
        options: { 'web-url': string, pid: string, version: string, 'login-token': string },
      });
      return syncDesktopBridgeSession({
        webUrl: required(values['web-url'], 'web-url'),
        pid: Number(required(values.pid, 'pid')),
        appVersion: values.version,
        loginToken: values['login-token'],
      });
    }
    case 'resolve-owner': {
      const { values } = parseArgs({
        args,
        options: { 'login-token': string },
      });
      return resolveDesktopSessionOwner({ loginToken: values['login-token'] });
    }
    case 'cleanup-bridge': {
      const { values } = parseArgs({ args, options: { pid: string } });
      return { cleaned: cleanupDesktopBridge(values.pid === undefined ? undefined : validatePid(Number(values.pid))) };
    }
    case 'import-repo': {
      const { values } = parseArgs({ args, options: { owner: string, dir: string } });
      const owner = required(values.owner, 'owner');
      if (!uuidV4.test(owner)) throw new Error('桌面身份必须是有效的 v4 UUID。');
      const directory = required(values.dir, 'dir');
      try {
        return await importLocalRepositoryToDesktop({ owner, directory });
      } catch (error) {
        // 主进程只读取标准输出，用业务错误回传目录选择提示。
        if (error instanceof Error && error.message.startsWith('无法读取本地 Git 仓库')) {
          return {
            canceled: false,
            directory,
            error: '无法读取 Git 工作树。请选择 Git 仓库根目录或其子目录，并确认已安装 Git 且有读取权限。',
          } satisfies DesktopImportRepoResult;
        }
        throw error;
      }
    }
    default:
      throw new Error('桌面桥接命令须为 init-bridge、sync-session、resolve-owner、cleanup-bridge 或 import-repo。');
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runCommand(process.argv.slice(2))
    .then(result => console.log(JSON.stringify(result)))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
