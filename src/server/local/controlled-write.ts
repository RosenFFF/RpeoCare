import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { createTwoFilesPatch, structuredPatch } from 'diff';
import type {
  LocalControlledWriteInput,
  LocalControlledWriteResult,
  LocalPatchBundleResult,
} from '../../contracts/local-dev';
import type { SecurityGuardReport } from '../../contracts/studio';
import {
  analyzeLocalFileDiff,
  currentHead,
  headEntries,
  locateFile,
  openRepository,
  repositoryInfo,
  safePath,
  workingStatus,
  workingText,
} from './git-tree';

const maxFileBytes = 120 * 1024;
const unbornHead = '0'.repeat(40);

function sha256(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}

function decodeText(bytes: Buffer) {
  if (bytes.includes(0) || !isUtf8(bytes)) throw new Error('二进制或非 UTF-8 文件无法生成文本补丁。');
  return bytes.toString('utf8');
}

function hasPathAliasOrSymlink(target: string, stat = lstatSync(target)): boolean {
  return stat.isSymbolicLink() || relative(target, realpathSync.native(target)) !== '';
}

function assertRepositoryRoot(rootPath: string) {
  const rootStat = lstatSync(rootPath, { throwIfNoEntry: false });
  if (!rootStat || !rootStat.isDirectory() || hasPathAliasOrSymlink(rootPath, rootStat)) {
    throw new Error('受控写入必须使用真实的 Git 工作树根目录（不能为符号链接或路径别名）。');
  }
  const repo = openRepository(rootPath);
  if (relative(repo.root, realpathSync.native(rootPath)) !== '') {
    throw new Error('受控写入必须使用 Git 工作树根目录。');
  }
  return repo;
}

function ensureParentDirectories(root: string, path: string) {
  const parts = path.split('/');
  let current = root;
  for (let index = 0; index < parts.length - 1; index += 1) {
    current = join(current, parts[index]);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isDirectory() || hasPathAliasOrSymlink(current, stat)) {
        throw new Error('目标父目录含符号链接或目录别名，已阻断写入。');
      }
      continue;
    }
    mkdirSync(current);
    const created = lstatSync(current);
    if (!created || !created.isDirectory() || hasPathAliasOrSymlink(current, created)) {
      throw new Error('目标父目录创建后校验失败。');
    }
  }
  return join(root, path);
}

function readExistingForWrite(target: string) {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return { exists: false as const, content: '' };
  if (!stat.isFile() || hasPathAliasOrSymlink(target, stat)) {
    throw new Error('目标文件含符号链接或目录别名，已阻断写入。');
  }
  const content = workingText({ target, stat });
  return { exists: true as const, content };
}

function writeCheckedFile(target: string, bytes: Buffer, existed: boolean) {
  const flags: string | number = process.platform === 'win32'
    ? (existed ? 'w' : 'wx')
    : (constants.O_WRONLY | (constants.O_NOFOLLOW || 0)
      | (existed ? constants.O_TRUNC : constants.O_CREAT | constants.O_EXCL));
  let fd: number;
  try {
    fd = openSync(target, flags, 0o666);
  } catch (error) {
    throw new Error(`无法安全打开目标文件：${error instanceof Error ? error.message : '未知错误'}`);
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new Error('目标文件不是普通文件。');
    let written = 0;
    while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written);
    const after = fstatSync(fd);
    const current = lstatSync(target, { throwIfNoEntry: false });
    if (after.size !== bytes.length || !current || current.isSymbolicLink()
      || current.dev !== opened.dev || current.ino !== opened.ino) {
      throw new Error('写入后的文件发生竞态变化，已阻断回执。');
    }
    return written;
  } finally {
    closeSync(fd);
  }
}

function headContent(repo: ReturnType<typeof openRepository>, path: string) {
  const head = currentHead(repo);
  if (head === unbornHead) return '';
  if (!headEntries(repo, head, [path]).has(path)) return '';
  const bytes = repo.git(['show', '--no-ext-diff', '--no-textconv', `HEAD:${path}`], 1);
  return bytes.length ? decodeText(bytes) : '';
}

function makeDiff(path: string, before: string, after: string) {
  return createTwoFilesPatch(`a/${path}`, `b/${path}`, before, after, '', '', { context: 3 }) ?? '';
}

function securityFor(root: string, path: string, content: string, diff: string, allAdded: boolean) {
  try {
    return analyzeLocalFileDiff(root, path, content, diff, allAdded);
  } catch (error) {
    const message = error instanceof Error ? error.message : '安全扫描失败。';
    const security: SecurityGuardReport = {
      passed: false, score: 0,
      findings: [{ id: 'security-analysis-failed', severity: 'high', rule: 'SECURITY_SCAN_FAILED', message,
        suggestion: '请重新读取工作树并人工检查该文件。' }],
      referencedPaths: [], verifiedReferenceRate: 1,
    };
    return {
      security, addedLines: [], diffNewFindingCount: 1, legacyFindingCount: 0,
      additions: 0, deletions: 0,
      riskSummary: {
        diffNewCount: 1, legacyCount: 0, highestDiffSeverity: 'high' as const,
        highestOverallSeverity: 'high' as const, score: 0,
      },
    };
  }
}

export function writeControlledLocalFile(
  rootPath: string,
  input: LocalControlledWriteInput,
): LocalControlledWriteResult {
  const repo = assertRepositoryRoot(rootPath);
  if (!input || typeof input !== 'object') throw new Error('受控写入参数无效。');
  if (!['studio-patch', 'studio-test', 'audit-remediation', 'local-discard', 'local-quick-fix', 'local-test-draft'].includes(input.source)) {
    throw new Error('写入来源无效。');
  }
  const path = safePath(input.path);
  if (typeof input.content !== 'string' || input.content.includes('\0')) {
    throw new Error('写入内容必须是无 NUL 字节的 UTF-8 文本。');
  }
  const bytes = Buffer.from(input.content, 'utf8');
  if (bytes.length > maxFileBytes) throw new Error('写入文件超过 120 KiB 限制。');
  if (input.expectedBeforeSha256 !== undefined && !/^[0-9a-f]{64}$/i.test(input.expectedBeforeSha256)) {
    throw new Error('expectedBeforeSha256 必须是 64 位 SHA-256。');
  }
  const target = ensureParentDirectories(repo.root, path);
  const before = readExistingForWrite(target);
  if (before.exists && !input.allowOverwrite) throw new Error('目标文件已存在，请确认允许覆盖后重试。');
  if (before.exists && input.expectedBeforeSha256
    && sha256(Buffer.from(before.content, 'utf8')) !== input.expectedBeforeSha256.toLowerCase()) {
    throw new Error('目标文件在读取后发生并发修改，SHA-256 不匹配，请刷新后重试。');
  }
  if (!before.exists && input.expectedBeforeSha256) {
    throw new Error('目标文件已被删除，无法通过并发校验，请刷新后重试。');
  }
  writeCheckedFile(target, bytes, before.exists);
  const afterContent = readExistingForWrite(target).content;
  const previousContent = before.exists ? before.content : '';
  const diff = makeDiff(path, previousContent, afterContent);
  const headBaseline = headContent(repo, path);
  const headDiff = makeDiff(path, headBaseline, afterContent);
  const analysis = securityFor(repo.root, path, afterContent, headDiff, !before.exists && !headBaseline);
  return {
    path, action: before.exists ? 'updated' : 'created', bytesWritten: bytes.length,
    afterSha256: sha256(bytes), diff, security: analysis.security,
    writtenAt: new Date().toISOString(),
  };
}

function gitPatch(path: string, before: string, after: string, kind: string, previousPath?: string) {
  const oldPath = kind === 'renamed' ? (previousPath ?? path) : path;
  const oldFile = kind === 'added' ? '/dev/null' : `a/${oldPath}`;
  const newFile = kind === 'deleted' ? '/dev/null' : `b/${path}`;
  const structured = structuredPatch(oldFile, newFile, before, after, '', '', { context: 3 });
  const lines = [`diff --git a/${oldPath} b/${path}`];
  if (kind === 'added') lines.push('new file mode 100644');
  if (kind === 'deleted') lines.push('deleted file mode 100644');
  if (kind === 'renamed' && oldPath !== path) {
    lines.push(`rename from ${oldPath}`);
    lines.push(`rename to ${path}`);
  }
  if (structured.hunks.length > 0) {
    lines.push(`--- ${oldFile}`);
    lines.push(`+++ ${newFile}`);
    for (const hunk of structured.hunks) {
      lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`);
      lines.push(...hunk.lines);
    }
  }
  return lines.join('\n') + '\n';
}

export function buildLocalPatchBundle(
  rootPath: string,
  paths?: string[],
): LocalPatchBundleResult {
  const repo = assertRepositoryRoot(rootPath);
  const info = repositoryInfo(repo);
  const status = workingStatus(repo);
  const selected = paths === undefined
    ? status.changes.map(item => item.path)
    : [...new Set(paths.map(item => safePath(item)))];
  if (selected.length > 30) throw new Error('单次补丁包最多包含 30 个文件。');
  const selectedSet = new Set(selected);
  const changes = status.changes.filter(item => selectedSet.has(item.path)
    || (item.previousPath !== undefined && selectedSet.has(item.previousPath)));
  if (paths !== undefined) {
    const missing = selected.filter(path => !changes.some(item => item.path === path));
    if (missing.length) throw new Error(`指定路径不是当前工作树变更：${missing.join(', ')}`);
  }
  const patches: string[] = [];
  const included: string[] = [];
  let securityPassed = true;
  let diffNewFindingCount = 0;
  for (const change of changes) {
    if (change.skipReason) {
      if (paths !== undefined) throw new Error(`${change.path}：${change.skipReason}`);
      continue;
    }
    const path = safePath(change.path);
    const present = change.kind === 'deleted' ? undefined : locateFile(repo.root, path);
    let after = '';
    try {
      if (present) after = workingText(present);
    } catch (error) {
      if (paths !== undefined) throw error;
      continue;
    }
    let before: string;
    try {
      before = headContent(repo, safePath(change.previousPath ?? path));
    } catch {
      if (paths !== undefined) throw new Error(`${path}：无法读取 HEAD 基线文件。`);
      continue;
    }
    const kind = change.kind === 'untracked' || (!before && after)
      ? 'added' : change.kind === 'deleted' ? 'deleted' : 'modified';
    const diff = gitPatch(path, before, after, change.kind === 'renamed' ? 'renamed' : kind, change.previousPath);
    if (!diff.trim()) continue;
    const analysis = securityFor(repo.root, path, after, diff, kind === 'added');
    securityPassed &&= analysis.security.passed;
    diffNewFindingCount += analysis.diffNewFindingCount;
    patches.push(diff);
    included.push(path);
  }
  const patch = patches.join('');
  return {
    repoName: info.workspace.repoName,
    branch: info.workspace.branch,
    headSha: info.workspace.headSha,
    fileCount: included.length, paths: included, patch, patchSha256: sha256(patch),
    generatedAt: new Date().toISOString(), securityPassed, diffNewFindingCount,
  };
}


