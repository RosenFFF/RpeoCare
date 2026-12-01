import { isUtf8 } from 'node:buffer';
import { readFileSync, lstatSync, readdirSync, realpathSync, type Dirent } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { RepoSnapshot } from '../../contracts/audit';
import type {
  LocalContributionContract,
  LocalEngineeringGateCheckId,
  LocalEngineeringGateItem,
  LocalEngineeringGateReport,
  LocalGateCheckStatus,
} from '../../contracts/local-dev';
import type { LocalChangedFile } from '../../contracts/zones';
import { inspectLocalContributionContract } from './contribution-contract';
import { openRepository } from './git-tree';

const ignoredDirectories = new Set(['.git', 'node_modules', '.next', 'dist', 'target', '.venv']);
const textReadLimit = 16 * 1024 * 1024;
const largeFileLimit = 5 * 1024 * 1024;
const blockerFileLimit = 25 * 1024 * 1024;

type RepositoryHandle = ReturnType<typeof openRepository>;
type GateContext = {
  root: string;
  repository?: RepositoryHandle;
  listedFiles?: string[];
  listingError?: string;
};
type ReadResult = { text?: string; error?: string };

function safeStat(path: string, root?: string) {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || !root || !stat.isFile() || stat.isSymbolicLink()) return stat;
    return pathInside(root, realpathSync.native(path)) ? stat : undefined;
  } catch { return undefined; }
}

function relativePath(root: string, path: string): string | undefined {
  const candidate = path.replace(/\\/g, '/');
  if (!candidate || isAbsolute(candidate) || /^[a-z]:\//i.test(candidate)) return undefined;
  const parts = candidate.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return undefined;
  return parts.join('/');
}

function pathInside(root: string, target: string): boolean {
  const relativeTarget = relative(root, target);
  return !isAbsolute(relativeTarget) && relativeTarget !== '..' && !relativeTarget.startsWith(`..${sep}`);
}

function excludedPath(path: string): boolean {
  return path.split('/').some(part => ignoredDirectories.has(part));
}

function readTextFile(root: string, path: string): ReadResult {
  const safe = relativePath(root, path);
  if (!safe || excludedPath(safe)) return { error: '路径不在可检查的工作树范围内。' };
  const target = join(root, ...safe.split('/'));
  try {
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return { error: '文件不存在。' };
    if (!stat.isFile() || stat.isSymbolicLink()) return { error: '文件不是可安全读取的普通文件。' };
    if (!pathInside(root, realpathSync.native(target))) return { error: '文件路径穿越了工作树边界。' };
    if (stat.size > textReadLimit) return { error: '文件超过文本扫描大小上限。' };
    const bytes = readFileSync(target);
    if (bytes.includes(0) || !isUtf8(bytes)) return { error: '文件不是 UTF-8 文本。' };
    return { text: bytes.toString('utf8') };
  } catch (error) {
    return { error: error instanceof Error ? error.message : '无法读取文件。' };
  }
}

function fallbackFiles(root: string): { files: string[]; error?: string } {
  const files: string[] = [];
  let failed = false;
  function visit(directory: string) {
    let entries: Dirent[];
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { failed = true; return; }
    for (const entry of entries) {
      if (ignoredDirectories.has(entry.name)) continue;
      const target = join(directory, entry.name);
      let stat;
      try { stat = lstatSync(target, { throwIfNoEntry: false }); } catch { failed = true; continue; }
      if (!stat) { failed = true; continue; }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) visit(target);
      else if (stat.isFile()) files.push(relative(root, target).replace(/\\/g, '/'));
    }
  }
  visit(root);
  return { files, ...(failed ? { error: '回退遍历时有文件无法读取。' } : {}) };
}

function listWorktreeFiles(context: GateContext): string[] {
  if (context.listedFiles) return context.listedFiles;
  try {
    if (context.repository) {
      const raw = context.repository.git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
      const files = raw.toString('utf8').split('\0').map(path => relativePath(context.root, path))
        .filter((path): path is string => Boolean(path && !excludedPath(path)));
      context.listedFiles = [...new Set(files)];
      return context.listedFiles;
    }
  } catch (error) {
    context.listingError = error instanceof Error ? error.message : '无法读取 Git 文件清单。';
  }
  const fallback = fallbackFiles(context.root);
  context.listingError ||= fallback.error;
  context.listedFiles = [...new Set(fallback.files.map(path => relativePath(context.root, path)).filter(
    (path): path is string => Boolean(path && !excludedPath(path)),
  ))];
  return context.listedFiles;
}

function changedPaths(context: GateContext, changedFiles?: LocalChangedFile[]): Array<{ path: string; deleted: boolean }> {
  if (changedFiles) {
    return changedFiles.flatMap(file => {
      const path = relativePath(context.root, file.path);
      return path ? [{ path, deleted: file.kind === 'deleted' }] : [];
    });
  }
  if (!context.repository) return [];
  try {
    const rows = context.repository.git(['status', '--porcelain=v1', '-z', '-uall']).toString('utf8').split('\0');
    const result: Array<{ path: string; deleted: boolean }> = [];
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!row || row.length < 3) continue;
      const status = row.slice(0, 2);
      const path = relativePath(context.root, row.slice(3));
      if (!path) continue;
      if (status.includes('R') || status.includes('C')) index += 1;
      result.push({ path, deleted: status.includes('D') });
    }
    return result;
  } catch { return []; }
}

function item(id: LocalEngineeringGateCheckId, title: string, status: LocalGateCheckStatus, summary: string,
  affectedPaths: string[] = [], suggestion?: string): LocalEngineeringGateItem {
  return { id, title, status, summary, affectedPaths: [...new Set(affectedPaths)], ...(suggestion ? { suggestion } : {}) };
}

function sensitiveFile(path: string): boolean {
  const name = basename(path).toLowerCase();
  if (/^\.env(?:$|\.)/.test(name) && !['.env.example', '.env.sample', '.env.template'].includes(name)) return true;
  if (name === 'id_rsa' || name === 'credentials.json' || name === '.model-key') return true;
  return ['.pem', '.key', '.p12'].includes(extname(name));
}

function gateGitignore(context: GateContext): LocalEngineeringGateItem {
  const result = readTextFile(context.root, '.gitignore');
  if (!result.text) {
    return item('gitignore-hygiene', 'Git 忽略规则', 'needs_attention', '根目录缺少可读取的 .gitignore。', ['.gitignore'], '补充 .env 与依赖产物忽略规则。');
  }
  const lines = result.text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  const hasEnv = lines.some(line => /^(?:\/)?\.env(?:$|\.\*?$)/.test(line) || line === '*.env' || line === '.env.*');
  const hasDependencies = lines.some(line => /(?:^|\/)node_modules\/?$/.test(line) || line === '.pnpm-store/' || line === '.yarn/cache/');
  const missing = [!hasEnv && '.env', !hasDependencies && 'node_modules/'].filter(Boolean) as string[];
  if (missing.length) return item('gitignore-hygiene', 'Git 忽略规则', 'needs_attention', `缺少忽略规则：${missing.join('、')}。`, ['.gitignore'], '补充环境变量与依赖产物的忽略规则。');
  return item('gitignore-hygiene', 'Git 忽略规则', 'pass', '已配置环境变量和常见依赖产物忽略规则。');
}

function gateSensitiveFiles(context: GateContext): LocalEngineeringGateItem {
  const paths = listWorktreeFiles(context).filter(sensitiveFile).filter(path => {
    const stat = safeStat(join(context.root, ...path.split('/')), context.root);
    return Boolean(stat?.isFile() && !stat.isSymbolicLink());
  });
  if (context.listingError) return item('sensitive-files', '敏感文件', 'blocker', `无法完整读取未忽略文件清单：${context.listingError}`, paths, '修复目录权限或 Git 工作树后重新检查。');
  if (paths.length) return item('sensitive-files', '敏感文件', 'blocker', '发现未被 Git 忽略的敏感文件。', paths, '移除敏感文件或加入 .gitignore，并轮换已暴露凭据。');
  return item('sensitive-files', '敏感文件', 'pass', '未发现未被 Git 忽略的敏感文件。');
}

function gateLockfiles(root: string): LocalEngineeringGateItem {
  const names = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'];
  const present = names.filter(name => Boolean(safeStat(join(/*turbopackIgnore: true*/ root, name))?.isFile()));
  let hasDependencies = false;
  const packageResult = readTextFile(root, 'package.json');
  if (packageResult.text) {
    try {
      const manifest = JSON.parse(packageResult.text) as Record<string, unknown>;
      hasDependencies = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
        .some(key => manifest[key] && typeof manifest[key] === 'object' && Object.keys(manifest[key] as object).length > 0);
    } catch { return item('lockfile-consistency', '依赖锁文件', 'needs_attention', 'package.json 无法解析。', ['package.json']); }
  }
  if (present.length > 1) return item('lockfile-consistency', '依赖锁文件', 'needs_attention', `检测到多个 Node 锁文件：${present.join('、')}。`, present, '保留项目实际使用的单一包管理器锁文件。');
  if (hasDependencies && !present.length) return item('lockfile-consistency', '依赖锁文件', 'needs_attention', 'package.json 声明了依赖，但根目录没有锁文件。', ['package.json'], '提交与包管理器匹配的锁文件。');
  return item('lockfile-consistency', '依赖锁文件', 'pass', 'Node 依赖锁文件状态一致。');
}

export function hasMergeConflictBlock(text: string): boolean {
  const startMarker = /^<{7}(?:\s|$)/;
  const baseMarker = /^\|{7}(?:\s|$)/;
  const separatorMarker = /^={7}\s*$/;
  const endMarker = /^>{7}(?:\s|$)/;
  let state: 'start' | 'separator' | 'end' = 'start';
  for (const line of text.split(/\r?\n/)) {
    if (state === 'start') {
      if (startMarker.test(line)) state = 'separator';
      continue;
    }
    if (state === 'separator') {
      if (separatorMarker.test(line)) state = 'end';
      else if (baseMarker.test(line) || startMarker.test(line)) state = 'separator';
      continue;
    }
    if (endMarker.test(line)) return true;
    if (startMarker.test(line)) state = 'separator';
  }
  return false;
}

function gateConflictMarkers(context: GateContext, changedFiles?: LocalChangedFile[]): LocalEngineeringGateItem {
  const changed = changedPaths(context, changedFiles).filter(entry => !entry.deleted);
  if (!changed.length) {
    return item('merge-conflict-markers', '合并冲突标记', 'pass', '未在当前未提交变更中发现 Git 合并冲突标记。');
  }
  const paths = [...new Set(changed.map(entry => entry.path))];
  const affected: string[] = [];
  const failures: string[] = [];
  for (const path of paths) {
    const result = readTextFile(context.root, path);
    if (result.error) {
      if (!result.error.includes('不是 UTF-8 文本')) failures.push(path);
      continue;
    }
    if (hasMergeConflictBlock(result.text ?? '')) affected.push(path);
  }
  if (failures.length) return item('merge-conflict-markers', '合并冲突标记', 'blocker', '无法读取变更文件，不能确认是否存在合并冲突标记。', failures, '修复文件权限或文件类型后重新检查。');
  if (affected.length) return item('merge-conflict-markers', '合并冲突标记', 'blocker', '发现 Git 合并冲突标记。', affected, '解决冲突并删除所有冲突标记后再提交。');
  return item('merge-conflict-markers', '合并冲突标记', 'pass', '未发现残留的 Git 合并冲突标记。');
}

const secretPatterns = [/sk-[A-Za-z0-9]{20,}/, /ghp_[A-Za-z0-9]{20,}/, /AKIA[0-9A-Z]{16}/, /-----BEGIN (?:RSA |OPENSSH |EC |)PRIVATE KEY-----/];

function gateWorkingTreeSecrets(context: GateContext, changedFiles?: LocalChangedFile[]): LocalEngineeringGateItem {
  const changed = changedPaths(context, changedFiles).filter(entry => !entry.deleted);
  const affected: string[] = [];
  const failures: string[] = [];
  for (const { path } of changed) {
    const result = readTextFile(context.root, path);
    if (result.error) {
      if (!result.error.includes('不是 UTF-8 文本')) failures.push(path);
      continue;
    }
    if (secretPatterns.some(pattern => pattern.test(result.text ?? ''))) affected.push(path);
  }
  if (failures.length) return item('working-tree-secrets', '工作树硬编码密钥', 'blocker', '无法完整读取当前变更文件，不能确认是否含高危密钥。', failures, '修复文件读取问题后重新检查。');
  if (affected.length) return item('working-tree-secrets', '工作树硬编码密钥', 'blocker', '发现当前变更文件含高危硬编码密钥。', affected, '立即移除密钥并轮换已暴露凭据。');
  return item('working-tree-secrets', '工作树硬编码密钥', 'pass', '当前未提交变更中未发现高危硬编码密钥。');
}

function gateLargeFiles(context: GateContext): LocalEngineeringGateItem {
  const affected: string[] = [];
  const blockers: string[] = [];
  for (const path of listWorktreeFiles(context)) {
    const stat = safeStat(join(context.root, ...path.split('/')), context.root);
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) continue;
    const database = /\.(?:sqlite|db)$/i.test(path);
    if (stat.size > blockerFileLimit) blockers.push(path);
    else if (stat.size > largeFileLimit || database) affected.push(path);
  }
  const allAffected = [...blockers, ...affected];
  if (context.listingError) return item('large-binary-guard', '大文件与数据库', 'blocker', `无法完整读取未忽略文件清单：${context.listingError}`, allAffected, '修复目录权限或 Git 工作树后重新检查。');
  if (blockers.length) return item('large-binary-guard', '大文件与数据库', 'blocker', '发现超过 25 MiB 的未忽略文件。', allAffected, '移除大文件或使用适合的制品存储。');
  if (affected.length) return item('large-binary-guard', '大文件与数据库', 'needs_attention', '发现超过 5 MiB 的文件或未忽略数据库文件。', allAffected, '确认文件是否应提交，并将数据库或大文件加入忽略规则。');
  return item('large-binary-guard', '大文件与数据库', 'pass', '未发现需要拦截的大文件或未忽略数据库文件。');
}

function gateLicenseCompatibility(
  context: GateContext,
  changedFiles?: LocalChangedFile[],
  precomputedContract?: LocalContributionContract,
): LocalEngineeringGateItem {
  const changed = changedPaths(context, changedFiles).filter(entry => !entry.deleted).map(entry => entry.path);
  const contract = precomputedContract ?? inspectLocalContributionContract(context.root, {
    changedPaths: changed,
    repository: context.repository,
  });
  const check = contract.licenseCheck;
  const affected = check.addedDependencies.length > 0
    ? [...new Set(check.addedDependencies.map(dep => dep.manifest))]
    : [];
  const suggestion = check.status === 'blocker'
    ? '移除与主仓库开源协议冲突的强传染依赖，或更换为 MIT/Apache-2.0 等兼容许可替代库。'
    : check.status === 'needs_attention'
      ? '请核对新增依赖的开源协议条款，确认符合本仓库合规与分发要求。'
      : undefined;
  return item('license-compatibility', '开源许可证兼容', check.status, check.summary, affected, suggestion);
}

/** 执行零联网的本机提交前工程安全门禁（7 项：含开源许可证兼容性守卫）。 */
export function runLocalEngineeringGate(rootPath: string, options?: {
  snapshot?: RepoSnapshot;
  changedFiles?: LocalChangedFile[];
  repository?: RepositoryHandle;
  contributionContract?: LocalContributionContract;
}): LocalEngineeringGateReport {
  let root = resolve(rootPath);
  try {
    const stat = lstatSync(root, { throwIfNoEntry: false });
    if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error('根目录不是安全的真实目录。');
    root = realpathSync.native(root);
  } catch { root = resolve(rootPath); }
  const context: GateContext = { root, repository: options?.repository };
  if (!context.repository) {
    try { context.repository = openRepository(root); } catch { /* 非 Git 目录由回退遍历继续检查。 */ }
  }

  const checks = [
    gateGitignore(context), gateSensitiveFiles(context), gateLockfiles(root),
    gateConflictMarkers(context, options?.changedFiles), gateWorkingTreeSecrets(context, options?.changedFiles),
    gateLargeFiles(context), gateLicenseCompatibility(context, options?.changedFiles, options?.contributionContract),
  ];
  let blockerCount = 0;
  let attentionCount = 0;
  let passCount = 0;
  for (const check of checks) {
    if (check.status === 'blocker') blockerCount += 1;
    else if (check.status === 'needs_attention') attentionCount += 1;
    else if (check.status === 'pass') passCount += 1;
  }
  return { inspectedAt: new Date().toISOString(), readyForPr: blockerCount === 0, blockerCount, attentionCount, passCount, items: checks };
}
