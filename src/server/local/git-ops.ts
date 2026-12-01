import { lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import type {
  LocalBranchSummary,
  LocalGitActionInput,
  LocalGitActionResult,
  LocalGitIdentityStatus,
  LocalGitOverview,
  LocalStashEntry,
} from '../../contracts/local-dev';
import { currentHead, locateFile, openRepository, safePath } from './git-tree';

const unbornHead = '0'.repeat(40);
const maxDiscardPaths = 50;
const maxStagePaths = 100;
const maxHunkPatchBytes = 64 * 1024;

function buildValidatedSingleHunkPatch(relPath: string, rawPatch: string): string {
  if (typeof rawPatch !== 'string' || !rawPatch.trim() || rawPatch.includes('\0')) {
    throw new Error('补丁块内容无效或包含非法字符。');
  }
  const normalized = rawPatch.replace(/\r\n/g, '\n');
  if (Buffer.byteLength(normalized, 'utf8') > maxHunkPatchBytes) {
    throw new Error('单个差异块补丁超过 64 KiB 安全上限。');
  }

  const lines = normalized.split('\n');
  // 去掉尾部空行后重新规范末尾单个换行
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  let hunkHeaderCount = 0;
  let diffGitHeaderCount = 0;
  const hunkBodyLines: string[] = [];
  let inHunk = false;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      diffGitHeaderCount += 1;
      if (diffGitHeaderCount > 1) {
        throw new Error('单次 Hunk 操作仅允许包含单个文件的单个差异块。');
      }
      if (!line.includes(`b/${relPath}`) && !line.includes(`a/${relPath}`)) {
        throw new Error('补丁块目标文件与请求路径不一致，已阻断应用。');
      }
      continue;
    }
    if (!inHunk) {
      if (line.startsWith('--- ')) {
        const headerTarget = line.slice(4).trim();
        if (headerTarget !== '/dev/null' && headerTarget !== `a/${relPath}`) {
          throw new Error('补丁块源文件路径与目标不匹配。');
        }
        continue;
      }
      if (line.startsWith('+++ ')) {
        const headerTarget = line.slice(4).trim();
        if (headerTarget !== '/dev/null' && headerTarget !== `b/${relPath}`) {
          throw new Error('补丁块目标文件路径与请求路径不匹配。');
        }
        continue;
      }
      if (line.startsWith('index ') || line.startsWith('new file mode ') || line.startsWith('deleted file mode ')) {
        continue;
      }
    }
    if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(line)) {
      hunkHeaderCount += 1;
      if (hunkHeaderCount > 1) {
        throw new Error('单次 Hunk 操作仅允许应用一个 @@ 差异块。');
      }
      inHunk = true;
      hunkBodyLines.push(line);
      continue;
    }
    if (inHunk) {
      if (!/^[ +\-\\]/.test(line) && line !== '') {
        throw new Error('差异块正文包含不符合 Unified Diff 规范的行。');
      }
      hunkBodyLines.push(line === '' ? ' ' : line);
    }
  }

  if (hunkHeaderCount !== 1 || hunkBodyLines.length < 2) {
    throw new Error('未识别到有效的单个 Unified Diff Hunk（@@ ... @@）。');
  }

  return [
    `diff --git a/${relPath} b/${relPath}`,
    `--- a/${relPath}`,
    `+++ b/${relPath}`,
    ...hunkBodyLines,
    '',
  ].join('\n');
}

function assertRealWorktreeRoot(rootPath: string) {
  const stat = lstatSync(rootPath, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory() || stat.isSymbolicLink() || relative(rootPath, realpathSync.native(rootPath)) !== '') {
    throw new Error('本地 Git 操作必须作用于真实工作树根目录（禁止符号链接或目录别名）。');
  }
  const repo = openRepository(rootPath);
  if (relative(repo.root, realpathSync.native(rootPath)) !== '') {
    throw new Error('请选择 Git 工作树的根目录。');
  }
  return repo;
}

function tryGit(repo: ReturnType<typeof openRepository>, args: string[]): string {
  try {
    return repo.git(args).toString('utf8').trim();
  } catch {
    return '';
  }
}

function extractGitErrorDetail(error: unknown): string {
  const stderr = (error as { stderr?: string })?.stderr;
  return stderr || (error instanceof Error ? error.message : '');
}

function validateBranchName(
  repo: ReturnType<typeof openRepository>,
  rawName: string,
): string {
  const name = rawName.trim();
  if (
    !name ||
    name.length > 120 ||
    name === 'HEAD' ||
    name.startsWith('-') ||
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.endsWith('.') ||
    name.endsWith('.lock') ||
    name.includes('..') ||
    name.includes('@{') ||
    name.includes('//') ||
    /[\s~^:?*[\\\p{Cc}]/u.test(name)
  ) {
    throw new Error('分支名称不符合 Git 安全规范，请使用字母、数字、短横线或斜杠（如 feat/local-fix）。');
  }
  const check = repo.git(['check-ref-format', '--branch', name], 1).toString('utf8').trim();
  if (!check) {
    throw new Error('分支名称未通过 Git 引用格式校验。');
  }
  return check;
}

function validateRevisionRef(rawRef: string): string {
  const ref = rawRef.trim();
  if (!ref || ref.length > 120 || ref.startsWith('-') || ref.includes('..') || /[\s~^:?*[\\\p{Cc}]/u.test(ref)) {
    throw new Error('指定的基准引用不安全或格式无效。');
  }
  return ref;
}

function parseTrackCounts(track: string): { ahead?: number; behind?: number } {
  if (!track) return {};
  const aheadMatch = /\bahead\s+(\d+)\b/i.exec(track);
  const behindMatch = /\bbehind\s+(\d+)\b/i.exec(track);
  return {
    ...(aheadMatch ? { ahead: Number(aheadMatch[1]) } : {}),
    ...(behindMatch ? { behind: Number(behindMatch[1]) } : {}),
  };
}

function readCurrentBranchState(repo: ReturnType<typeof openRepository>) {
  const headSha = currentHead(repo);
  const symbolic = repo.git(['symbolic-ref', '--quiet', '--short', 'HEAD'], 1).toString('utf8').trim();
  if (symbolic) {
    return { currentBranch: symbolic, headSha, detached: false };
  }
  return {
    currentBranch: headSha === unbornHead ? 'main' : 'HEAD',
    headSha,
    detached: headSha !== unbornHead,
  };
}

/**
 * 探测当前仓库或全局配置中的 Git 提交者身份（user.name / user.email）。
 */
function probeGitIdentityWithRepo(repo: ReturnType<typeof openRepository>): LocalGitIdentityStatus {
  const userName = repo.git(['config', '--get', 'user.name'], 1).toString('utf8').trim();
  const userEmail = repo.git(['config', '--get', 'user.email'], 1).toString('utf8').trim();
  const configured = Boolean(userName && userEmail);
  return {
    configured,
    ...(userName ? { userName } : {}),
    ...(userEmail ? { userEmail } : {}),
  };
}

export function probeGitIdentity(rootPath: string): LocalGitIdentityStatus {
  return probeGitIdentityWithRepo(assertRealWorktreeRoot(rootPath));
}

/**
 * 列出本地 Git 分支列表（当前激活分支置顶，兼容尚未产生初始提交的空仓库）。
 */
function listLocalBranchesWithRepo(repo: ReturnType<typeof openRepository>, limit = 30): LocalBranchSummary[] {
  const clamped = Math.max(1, Math.min(80, Math.trunc(limit) || 30));
  const { currentBranch, headSha, detached } = readCurrentBranchState(repo);

  const format = [
    '%(refname:short)',
    '%(HEAD)',
    '%(objectname)',
    '%(objectname:short=8)',
    '%(contents:subject)',
    '%(committerdate:iso-strict)',
    '%(upstream:short)',
    '%(upstream:track,nobracket)',
  ].join('\x1f');

  const raw = repo.git(
    ['for-each-ref', '--sort=-committerdate', `--format=${format}%00`, 'refs/heads'],
    1,
  ).toString('utf8');

  const branches: LocalBranchSummary[] = [];
  for (const record of raw.split('\0')) {
    if (!record.trim()) continue;
    const [
      name = '',
      headFlag = '',
      sha = '',
      shortSha = '',
      subject = '',
      committedAt = '',
      upstream = '',
      track = '',
    ] = record.split('\x1f');
    if (!name) continue;
    const counts = parseTrackCounts(track);
    branches.push({
      name,
      current: headFlag.trim() === '*' || (!detached && name === currentBranch),
      headSha: sha,
      shortSha: shortSha || sha.slice(0, 8),
      subject: subject.trim(),
      committedAt: committedAt.trim(),
      ...(upstream.trim() ? { upstream: upstream.trim() } : {}),
      ...counts,
    });
  }

  if (branches.length === 0 && headSha === unbornHead) {
    return [
      {
        name: currentBranch || 'main',
        current: true,
        headSha: unbornHead,
        shortSha: 'unborn',
        subject: '尚未产生初始提交',
        committedAt: '',
      },
    ];
  }

  branches.sort((a, b) => Number(b.current) - Number(a.current));
  return branches.slice(0, clamped);
}

export function listLocalBranches(rootPath: string, limit = 30): LocalBranchSummary[] {
  return listLocalBranchesWithRepo(assertRealWorktreeRoot(rootPath), limit);
}

/**
 * 列出当前仓库的 Git Stash 临时贮藏栈。
 */
function listLocalStashesWithRepo(repo: ReturnType<typeof openRepository>, limit = 15): LocalStashEntry[] {
  if (currentHead(repo) === unbornHead) return [];
  const clamped = Math.max(1, Math.min(40, Math.trunc(limit) || 15));
  const raw = repo
    .git(['stash', 'list', `-n`, String(clamped), '--format=%gd%x1f%gs%x1f%cI%x00'], 1)
    .toString('utf8');

  const entries: LocalStashEntry[] = [];
  for (const record of raw.split('\0')) {
    if (!record.trim()) continue;
    const [ref = '', rawSubject = '', createdAt = ''] = record.split('\x1f');
    const idxMatch = /^stash@\{(\d+)\}$/.exec(ref.trim());
    if (!idxMatch) continue;
    const subject = rawSubject.trim();
    const branchMatch = /^(?:WIP on|On)\s+([^:]+):\s*(.*)$/i.exec(subject);
    entries.push({
      index: Number(idxMatch[1]),
      ref: ref.trim(),
      ...(branchMatch?.[1] ? { branch: branchMatch[1].trim() } : {}),
      message: (branchMatch?.[2] || subject || ref.trim()).trim(),
      createdAt: createdAt.trim(),
    });
  }
  return entries;
}

export function listLocalStashes(rootPath: string, limit = 15): LocalStashEntry[] {
  return listLocalStashesWithRepo(assertRealWorktreeRoot(rootPath), limit);
}

/**
 * 获取本地仓库分支、贮藏栈与提交身份总览。
 */
export function getLocalGitOverview(rootPath: string): LocalGitOverview {
  const repo = assertRealWorktreeRoot(rootPath);
  const { currentBranch, headSha, detached } = readCurrentBranchState(repo);
  return {
    currentBranch,
    headSha,
    detached,
    branches: listLocalBranchesWithRepo(repo),
    stashes: listLocalStashesWithRepo(repo),
    identity: probeGitIdentityWithRepo(repo),
  };
}

function normalizeAndVerifyPaths(root: string, rawPaths: string[], maxCount: number): string[] {
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new Error('请至少指定一个有效的文件相对路径。');
  }
  if (rawPaths.length > maxCount) {
    throw new Error(`单次受控 Git 操作最多支持 ${maxCount} 个文件。`);
  }
  const unique = [...new Set(rawPaths.map(item => safePath(item)))];
  for (const relPath of unique) {
    // 逐级检查父目录与目标文件不得为符号链接或路径别名
    const parts = relPath.split('/');
    let cursor = root;
    for (let i = 0; i < parts.length; i += 1) {
      cursor = join(cursor, parts[i]);
      const stat = lstatSync(cursor, { throwIfNoEntry: false });
      if (!stat) break;
      if (stat.isSymbolicLink() || relative(cursor, realpathSync.native(cursor)) !== '') {
        throw new Error(`路径 ${relPath} 包含符号链接或目录别名，已阻断操作。`);
      }
    }
  }
  return unique;
}

function assertNoSymlinkInPorcelain(repo: ReturnType<typeof openRepository>) {
  const rows = repo.git(['status', '--porcelain=v1', '-z', '-uall']).toString('utf8').split('\0');
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || row.length < 4) continue;
    const status = row.slice(0, 2);
    const path = row.slice(3);
    if (status.includes('R') || status.includes('C')) i += 1;
    try {
      const target = join(repo.root, ...safePath(path).split('/'));
      const stat = lstatSync(target, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) {
        throw new Error(`工作树存在符号链接变更（${path}），请先手动检查处理。`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('符号链接')) throw error;
    }
  }
}

function readPorcelainStatusEntries(repo: ReturnType<typeof openRepository>): Map<string, { xy: string; previousPath?: string }> {
  const map = new Map<string, { xy: string; previousPath?: string }>();
  const rows = repo.git(['status', '--porcelain=v1', '-z', '-uall']).toString('utf8').split('\0');
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || row.length < 4) continue;
    const xy = row.slice(0, 2);
    const path = row.slice(3);
    if (xy.includes('R') || xy.includes('C')) {
      const previousPath = rows[i + 1];
      i += 1;
      map.set(path, {
        xy,
        ...(previousPath ? { previousPath } : {}),
      });
      continue;
    }
    map.set(path, { xy });
  }
  return map;
}

/**
 * 执行受控本地 Git 敏捷操作（全程 shell: false 且由 openRepository 强制 core.hooksPath=NUL）。
 */
export function executeLocalGitAction(
  rootPath: string,
  input: LocalGitActionInput,
): LocalGitActionResult {
  const repo = assertRealWorktreeRoot(rootPath);
  const completedAt = () => new Date().toISOString();

  switch (input.action) {
    case 'switch-branch': {
      const targetBranch = validateBranchName(repo, input.branch);
      const refSha = tryGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${targetBranch}`]);
      if (!refSha) {
        throw new Error(`本地分支 ${targetBranch} 不存在，请先创建分支。`);
      }
      try {
        repo.git(['checkout', targetBranch, '--']);
      } catch (error) {
        const detail = extractGitErrorDetail(error);
        if (/overwritten by checkout|local changes|would be overwritten|please commit your changes or stash them/i.test(detail)) {
          throw new Error(`当前工作树有未提交修改与目标分支冲突，建议先点击「临时贮藏 (Stash)」后再切换分支。`);
        }
        throw new Error(`切换至分支 ${targetBranch} 失败：${detail || '请检查工作树状态。'}`);
      }
      const state = readCurrentBranchState(repo);
      return {
        action: 'switch-branch',
        ok: true,
        summary: `已安全切换至本地分支 ${state.currentBranch}。`,
        branch: state.currentBranch,
        headSha: state.headSha,
        completedAt: completedAt(),
      };
    }

    case 'create-branch': {
      const newBranch = validateBranchName(repo, input.branch);
      const already = tryGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${newBranch}`]);
      if (already) {
        throw new Error(`本地分支 ${newBranch} 已存在，可直接切换至该分支。`);
      }
      const head = currentHead(repo);
      const shouldCheckout = input.checkout !== false;
      if (head === unbornHead) {
        if (!shouldCheckout) {
          throw new Error('当前仓库尚未产生初始提交，仅支持创建并切换分支。');
        }
        repo.git(['checkout', '-b', newBranch]);
      } else {
        const args = shouldCheckout ? ['checkout', '-b', newBranch] : ['branch', newBranch];
        if (input.fromRef?.trim()) {
          args.push(validateRevisionRef(input.fromRef));
        }
        repo.git(args);
      }
      const state = readCurrentBranchState(repo);
      return {
        action: 'create-branch',
        ok: true,
        summary: shouldCheckout
          ? `已创建并切入本地分支 ${newBranch}。`
          : `已创建本地分支 ${newBranch}。`,
        branch: state.currentBranch,
        headSha: state.headSha,
        completedAt: completedAt(),
      };
    }

    case 'stage-files': {
      let affected: string[] = [];
      if (input.all) {
        assertNoSymlinkInPorcelain(repo);
        repo.git(['add', '-A']);
      } else {
        affected = normalizeAndVerifyPaths(repo.root, input.paths ?? [], maxStagePaths);
        repo.git(['add', '--', ...affected]);
      }
      const state = readCurrentBranchState(repo);
      return {
        action: 'stage-files',
        ok: true,
        summary: input.all ? '已将工作树全部变更加入暂存区。' : `已暂存 ${affected.length} 个文件。`,
        branch: state.currentBranch,
        headSha: state.headSha,
        ...(affected.length ? { affectedPaths: affected } : {}),
        completedAt: completedAt(),
      };
    }

    case 'unstage-files': {
      const head = currentHead(repo);
      let affected: string[] = [];
      if (input.all) {
        if (head === unbornHead) {
          repo.git(['rm', '--cached', '-r', '--ignore-unmatch', '--', '.'], 1);
        } else {
          repo.git(['reset', 'HEAD']);
        }
      } else {
        affected = normalizeAndVerifyPaths(repo.root, input.paths ?? [], maxStagePaths);
        if (head === unbornHead) {
          repo.git(['rm', '--cached', '-r', '--ignore-unmatch', '--', ...affected], 1);
        } else {
          repo.git(['reset', 'HEAD', '--', ...affected]);
        }
      }
      const state = readCurrentBranchState(repo);
      return {
        action: 'unstage-files',
        ok: true,
        summary: input.all ? '已清空暂存区（保留工作树修改）。' : `已取消暂存 ${affected.length} 个文件。`,
        branch: state.currentBranch,
        headSha: state.headSha,
        ...(affected.length ? { affectedPaths: affected } : {}),
        completedAt: completedAt(),
      };
    }

    case 'discard-files': {
      const targets = normalizeAndVerifyPaths(repo.root, input.paths, maxDiscardPaths);
      const head = currentHead(repo);
      const statusEntries = readPorcelainStatusEntries(repo);
      const trackedToRestore: string[] = [];
      const addedStagedToRemove: string[] = [];
      const renamedToRestore: Array<{ newPath: string; previousPath: string }> = [];
      const untrackedToRemove: string[] = [];

      for (const relPath of targets) {
        const entry = statusEntries.get(relPath);
        if (!entry) continue;
        const { xy, previousPath } = entry;
        if (xy === '??') {
          if (!input.includeUntracked) {
            throw new Error(`文件 ${relPath} 为未跟踪新文件，请显式确认删除未跟踪文件后再执行还原。`);
          }
          untrackedToRemove.push(relPath);
        } else if (xy[0] === 'A') {
          if (!input.includeUntracked) {
            throw new Error(`文件 ${relPath} 为新加入暂存区且尚未提交的文件，请显式确认删除新文件后再执行放弃，或先取消暂存。`);
          }
          addedStagedToRemove.push(relPath);
        } else if (xy[0] === 'R' && previousPath) {
          const safePrev = normalizeAndVerifyPaths(repo.root, [previousPath], 1)[0];
          renamedToRestore.push({ newPath: relPath, previousPath: safePrev });
        } else {
          trackedToRestore.push(relPath);
        }
      }

      // 不可逆还原前尝试通过 git stash create 留存不污染贮藏栈的恢复快照 SHA。
      let recoveryStashSha: string | undefined;
      const hasTrackedChanges = [...statusEntries.values()].some(item => item.xy !== '??');
      if (head !== unbornHead && hasTrackedChanges && (trackedToRestore.length + addedStagedToRemove.length + renamedToRestore.length) > 0) {
        const stashSha = tryGit(repo, ['stash', 'create', 'RepoCare discard-files 保护快照']);
        if (/^[0-9a-f]{40}$/i.test(stashSha)) {
          recoveryStashSha = stashSha;
        }
      }

      if (trackedToRestore.length > 0) {
        if (head === unbornHead) {
          throw new Error('当前仓库尚无初始提交（HEAD），无法将已暂存文件还原至历史版本。');
        }
        repo.git(['checkout', 'HEAD', '--', ...trackedToRestore]);
      }

      if (addedStagedToRemove.length > 0) {
        repo.git(['rm', '--cached', '--force', '--', ...addedStagedToRemove], 1);
      }

      for (const { newPath, previousPath } of renamedToRestore) {
        if (head === unbornHead) {
          throw new Error('当前仓库尚无初始提交（HEAD），无法还原重命名文件。');
        }
        repo.git(['reset', 'HEAD', '--', newPath, previousPath]);
        repo.git(['checkout', 'HEAD', '--', previousPath]);
        if (newPath !== previousPath) {
          const located = locateFile(repo.root, newPath);
          if (located) {
            if (located.stat.isSymbolicLink() || !located.stat.isFile()) {
              throw new Error(`拒绝移除非普通文件或符号链接：${newPath}。`);
            }
            unlinkSync(located.target);
          }
        }
      }

      for (const relPath of [...untrackedToRemove, ...addedStagedToRemove]) {
        const located = locateFile(repo.root, relPath);
        if (!located) continue;
        if (located.stat.isSymbolicLink() || !located.stat.isFile()) {
          throw new Error(`拒绝移除非普通文件或符号链接：${relPath}。`);
        }
        unlinkSync(located.target);
      }

      const affected = [
        ...trackedToRestore,
        ...addedStagedToRemove,
        ...renamedToRestore.map(item => item.newPath),
        ...untrackedToRemove,
      ];
      const state = readCurrentBranchState(repo);
      const recoveryHint = recoveryStashSha ? `（已自动留存恢复快照 ${recoveryStashSha.slice(0, 8)}）` : '';
      return {
        action: 'discard-files',
        ok: true,
        summary: affected.length > 0
          ? `已放弃 ${affected.length} 个文件的本地未提交改动${recoveryHint}。`
          : '目标文件已是干净状态。',
        branch: state.currentBranch,
        headSha: state.headSha,
        ...(recoveryStashSha ? { recoveryStashSha } : {}),
        affectedPaths: affected,
        completedAt: completedAt(),
      };
    }

    case 'stage-hunk':
    case 'unstage-hunk':
    case 'discard-hunk': {
      const [relPath] = normalizeAndVerifyPaths(repo.root, [input.path], 1);
      const patchText = buildValidatedSingleHunkPatch(relPath, input.hunkPatch);
      const head = currentHead(repo);
      let recoveryStashSha: string | undefined;

      if (input.action === 'discard-hunk' && head !== unbornHead) {
        const stashSha = tryGit(repo, ['stash', 'create', `RepoCare discard-hunk 保护快照 (${relPath})`]);
        if (/^[0-9a-f]{40}$/i.test(stashSha)) {
          recoveryStashSha = stashSha;
        }
      }

      const applyArgs =
        input.action === 'stage-hunk'
          ? ['apply', '--cached', '--recount', '--whitespace=nowarn', '-']
          : input.action === 'unstage-hunk'
            ? ['apply', '--cached', '-R', '--recount', '--whitespace=nowarn', '-']
            : ['apply', '-R', '--recount', '--whitespace=nowarn', '-'];

      try {
        repo.git(applyArgs, undefined, patchText);
      } catch (error) {
        const detail = extractGitErrorDetail(error);
        throw new Error(`应用单块差异操作失败（文件或暂存区可能已变化，请刷新后重试）：${detail || 'patch does not apply'}`);
      }

      const state = readCurrentBranchState(repo);
      const recoveryHint = recoveryStashSha ? `（已自动留存恢复快照 ${recoveryStashSha.slice(0, 8)}）` : '';
      const actionLabel =
        input.action === 'stage-hunk'
          ? `已将 ${relPath} 中的选定代码块加入暂存区。`
          : input.action === 'unstage-hunk'
            ? `已从暂存区撤回 ${relPath} 中的选定代码块。`
            : `已放弃 ${relPath} 中选定代码块的未暂存修改${recoveryHint}。`;

      return {
        action: input.action,
        ok: true,
        summary: actionLabel,
        branch: state.currentBranch,
        headSha: state.headSha,
        ...(recoveryStashSha ? { recoveryStashSha } : {}),
        affectedPaths: [relPath],
        completedAt: completedAt(),
      };
    }

    case 'stash-push': {
      const head = currentHead(repo);
      if (head === unbornHead) {
        throw new Error('仓库尚未产生初始提交，暂不支持执行 Git Stash 贮藏。');
      }
      const statusEntries = readPorcelainStatusEntries(repo);
      if (statusEntries.size === 0) {
        throw new Error('当前工作树干净无改动，无需贮藏。');
      }
      assertNoSymlinkInPorcelain(repo);
      const identity = probeGitIdentityWithRepo(repo);
      const cleanNote = (input.message ?? '').replace(/[\r\n\p{Cc}]+/gu, ' ').trim().slice(0, 120);
      const prefixArgs = identity.configured
        ? []
        : ['-c', 'user.name=RepoCare', '-c', 'user.email=local@repocare.invalid'];
      const stashArgs = [
        ...prefixArgs,
        '--no-literal-pathspecs',
        'stash',
        'push',
        ...(input.includeUntracked !== false ? ['-u'] : []),
        ...(cleanNote ? ['-m', cleanNote] : ['-m', 'RepoCare 临时工作树贮藏']),
      ];
      repo.git(stashArgs);
      const state = readCurrentBranchState(repo);
      return {
        action: 'stash-push',
        ok: true,
        summary: '已将当前未提交改动安全收入本地 Stash 贮藏栈。',
        branch: state.currentBranch,
        headSha: state.headSha,
        completedAt: completedAt(),
      };
    }

    case 'stash-pop': {
      const idx = input.index ?? 0;
      if (!Number.isSafeInteger(idx) || idx < 0 || idx > 50) {
        throw new Error('无效的贮藏条目索引。');
      }
      const stashes = listLocalStashesWithRepo(repo, Math.max(15, idx + 1));
      if (!stashes.some(s => s.index === idx)) {
        throw new Error(`未找到贮藏记录 stash@{${idx}}。`);
      }
      try {
        repo.git(['stash', 'pop', `stash@{${idx}}`]);
      } catch (error) {
        const detail = extractGitErrorDetail(error);
        throw new Error(`弹出恢复 stash@{${idx}} 时遇到冲突，请先检查工作树差异（${detail || '合并冲突'}）。`);
      }
      const state = readCurrentBranchState(repo);
      return {
        action: 'stash-pop',
        ok: true,
        summary: `已从 stash@{${idx}} 弹出恢复工作树改动。`,
        branch: state.currentBranch,
        headSha: state.headSha,
        completedAt: completedAt(),
      };
    }

    case 'commit': {
      const cleanMessage = input.message.replace(/\r\n/g, '\n').trim();
      if (!cleanMessage) {
        throw new Error('提交说明不能为空。');
      }
      if (cleanMessage.length > 8000) {
        throw new Error('提交说明长度不能超过 8000 个字符。');
      }
      const identity = probeGitIdentityWithRepo(repo);
      if (!identity.configured) {
        throw new Error('本机 Git 尚未配置提交身份，请先在终端设置 git config user.name 与 user.email。');
      }

      let finalMessage = cleanMessage;
      if (input.signoff === true && identity.userName && identity.userEmail) {
        const signoffTrailer = `Signed-off-by: ${identity.userName} <${identity.userEmail}>`;
        const alreadySigned = finalMessage
          .split(/\r?\n/)
          .some(line => line.trim().toLowerCase() === signoffTrailer.toLowerCase());
        if (!alreadySigned) {
          finalMessage = `${finalMessage}\n\n${signoffTrailer}`;
        }
      }

      let affectedPaths: string[] | undefined;
      if (input.paths && input.paths.length > 0) {
        affectedPaths = normalizeAndVerifyPaths(repo.root, input.paths, maxStagePaths);
        repo.git(['add', '--', ...affectedPaths]);
        repo.git(['commit', '--no-verify', '-m', finalMessage, '--', ...affectedPaths]);
      } else {
        const stagedNames = repo
          .git(['diff', '--cached', '--name-only', '-z'])
          .toString('utf8')
          .split('\0')
          .filter(Boolean);
        if (stagedNames.length === 0) {
          throw new Error('暂存区当前没有变更文件，请先暂存或在左侧勾选要提交的文件。');
        }
        affectedPaths = stagedNames;
        repo.git(['commit', '--no-verify', '-m', finalMessage]);
      }

      const state = readCurrentBranchState(repo);
      return {
        action: 'commit',
        ok: true,
        summary: `已在分支 ${state.currentBranch} 完成受控本地提交（${state.headSha.slice(0, 8)}）。`,
        branch: state.currentBranch,
        headSha: state.headSha,
        commitSha: state.headSha,
        affectedPaths,
        completedAt: completedAt(),
      };
    }
  }
}
