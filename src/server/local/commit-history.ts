import type {
  LocalCommitFileChange,
  LocalCommitInspection,
  LocalCommitLogEntry,
} from '../../contracts/local-dev';
import { runSecurityGuard } from '../studio/security-guard';
import { currentHead, openRepository } from './git-tree';

const unbornHead = '0'.repeat(40);
const defaultMaxDiffBytes = 64 * 1024;
const maxPatchBytes = 512 * 1024;

function tryGitText(repo: ReturnType<typeof openRepository>, args: string[]): string {
  try {
    return repo.git(args).toString('utf8').trim();
  } catch {
    return '';
  }
}

function resolveUnpushedShas(repo: ReturnType<typeof openRepository>, head = currentHead(repo)): Set<string> {
  if (head === unbornHead) return new Set();
  const upstream = tryGitText(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);

  if (upstream && !upstream.startsWith('@{')) {
    const out = tryGitText(repo, ['rev-list', `${upstream}..HEAD`]);
    return new Set(out ? out.split(/\r?\n/).filter(Boolean) : []);
  }

  const branch = tryGitText(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (branch) {
    const originRef = tryGitText(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);
    if (originRef) {
      const out = tryGitText(repo, ['rev-list', `refs/remotes/origin/${branch}..HEAD`]);
      return new Set(out ? out.split(/\r?\n/).filter(Boolean) : []);
    }
  }

  const remotes = tryGitText(repo, ['remote']);
  if (remotes) {
    const out = tryGitText(repo, ['rev-list', 'HEAD', '--not', '--remotes']);
    return new Set(out ? out.split(/\r?\n/).filter(Boolean) : []);
  }

  return new Set();
}

/**
 * 统计当前分支尚未推送至远端跟踪分支的本地 Commit 数量。
 */
export function countUnpushedCommits(rootPath: string): number {
  const repo = openRepository(rootPath);
  return resolveUnpushedShas(repo, currentHead(repo)).size;
}

function parseCommitNumstatLines(lines: string[]): { filesChanged: number; additions: number; deletions: number } {
  let filesChanged = 0;
  let additions = 0;
  let deletions = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    filesChanged += 1;
    const add = Number.parseInt(parts[0], 10);
    const del = Number.parseInt(parts[1], 10);
    if (Number.isFinite(add)) additions += add;
    if (Number.isFinite(del)) deletions += del;
  }
  return { filesChanged, additions, deletions };
}

/**
 * 读取本地近期 Git 提交历史时间线（含增删统计与 Ahead 未推送状态识别）。
 */
export function listLocalCommitHistory(rootPath: string, limit = 15): LocalCommitLogEntry[] {
  const repo = openRepository(rootPath);
  const head = currentHead(repo);
  if (head === unbornHead) return [];
  const clamped = Math.max(1, Math.min(50, Math.trunc(limit) || 15));
  const unpushedSet = resolveUnpushedShas(repo, head);

  const marker = '__REPOCARE_COMMIT__';
  const format = `${marker}%H%x1f%h%x1f%s%x1f%b%x1f%an%x1f%ae%x1f%cI%x1e`;
  const raw = repo
    .git(['log', `-n`, String(clamped), `--format=${format}`, '--numstat'])
    .toString('utf8');

  const entries: LocalCommitLogEntry[] = [];
  for (const chunk of raw.split(marker)) {
    if (!chunk.trim()) continue;
    const sepIdx = chunk.indexOf('\x1e');
    if (sepIdx < 0) continue;
    const header = chunk.slice(0, sepIdx);
    const statBlock = chunk.slice(sepIdx + 1);
    const [
      sha = '',
      shortSha = '',
      subject = '',
      body = '',
      authorName = '',
      authorEmail = '',
      committedAt = '',
    ] = header.split('\x1f');
    const cleanSha = sha.trim();
    if (!cleanSha) continue;
    const stats = parseCommitNumstatLines(statBlock.split(/\r?\n/));
    entries.push({
      sha: cleanSha,
      shortSha: shortSha.trim() || cleanSha.slice(0, 8),
      subject: subject.trim(),
      body: body.trim(),
      authorName: authorName.trim(),
      authorEmail: authorEmail.trim(),
      committedAt: committedAt.trim(),
      unpushed: unpushedSet.has(cleanSha),
      filesChanged: stats.filesChanged,
      additions: stats.additions,
      deletions: stats.deletions,
    });
  }

  return entries;
}

function extractAddedCodeFromDiff(diffText: string): string {
  const added: string[] = [];
  let inHunk = false;
  for (const line of diffText.split(/\r?\n/)) {
    if (/^(?:diff --git |index |--- |\+\+\+ )/.test(line)) {
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@ ')) {
      inHunk = true;
      continue;
    }
    if (inHunk && line.startsWith('+') && !line.startsWith('+++ ')) {
      added.push(line.slice(1));
    }
  }
  return added.join('\n');
}

/**
 * 深度检视单次本地提交的文件列表、Unified Diff、增量静态安全护栏评分与可导出补丁包。
 */
export function inspectLocalCommit(
  rootPath: string,
  sha: string,
  options?: { maxDiffBytes?: number },
): LocalCommitInspection {
  const cleanRef = sha.trim();
  if (!/^[0-9a-f]{7,40}$/i.test(cleanRef)) {
    throw new Error('提交 SHA 格式无效，请提供 7 至 40 位十六进制哈希值。');
  }
  const repo = openRepository(rootPath);
  const head = currentHead(repo);
  if (head === unbornHead) {
    throw new Error('当前仓库尚无历史提交。');
  }

  const fullSha = tryGitText(repo, ['rev-parse', '--verify', '--quiet', `${cleanRef}^{commit}`]);
  if (!/^[0-9a-f]{40}$/i.test(fullSha)) {
    throw new Error(`未在当前仓库找到提交 ${cleanRef}。`);
  }

  const unpushedSet = resolveUnpushedShas(repo, head);
  const metaRaw = repo
    .git(['show', '-s', '--format=%H%x1f%h%x1f%P%x1f%s%x1f%b%x1f%an%x1f%ae%x1f%cI', fullSha])
    .toString('utf8');
  const [
    commitSha = fullSha,
    shortSha = fullSha.slice(0, 8),
    parentsRaw = '',
    subject = '',
    body = '',
    authorName = '',
    authorEmail = '',
    committedAt = '',
  ] = metaRaw.split('\x1f');

  const firstParent = parentsRaw.trim().split(/\s+/).filter(Boolean)[0];

  // 解析文件变更类型与重命名映射
  const statusTokens = repo
    .git(['diff-tree', '--root', '-r', '-M', '--no-commit-id', '--name-status', '-z', fullSha])
    .toString('utf8')
    .split('\0');
  const kindMap = new Map<string, { kind: LocalCommitFileChange['kind']; previousPath?: string }>();
  for (let i = 0; i < statusTokens.length; i += 1) {
    const code = statusTokens[i];
    if (!code) continue;
    if (code.startsWith('R') || code.startsWith('C')) {
      const fromPath = statusTokens[i + 1] ?? '';
      const toPath = statusTokens[i + 2] ?? '';
      i += 2;
      if (toPath) {
        kindMap.set(toPath, { kind: 'renamed', previousPath: fromPath || undefined });
      }
    } else {
      const filePath = statusTokens[i + 1] ?? '';
      i += 1;
      if (!filePath) continue;
      const kind: LocalCommitFileChange['kind'] = code.startsWith('A')
        ? 'added'
        : code.startsWith('D')
          ? 'deleted'
          : 'modified';
      kindMap.set(filePath, { kind });
    }
  }

  const numstatTokens = repo
    .git(['diff-tree', '--root', '-r', '-M', '--no-commit-id', '--numstat', '-z', fullSha])
    .toString('utf8')
    .split('\0');
  const files: LocalCommitFileChange[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (let i = 0; i < numstatTokens.length; i += 1) {
    const token = numstatTokens[i];
    if (!token) continue;
    const parts = token.split('\t');
    if (parts.length < 3) continue;
    const add = Number.parseInt(parts[0], 10);
    const del = Number.parseInt(parts[1], 10);
    const safeAdd = Number.isFinite(add) ? add : 0;
    const safeDel = Number.isFinite(del) ? del : 0;
    totalAdditions += safeAdd;
    totalDeletions += safeDel;

    let filePath = parts[2];
    let previousPath: string | undefined;
    if (!filePath) {
      previousPath = numstatTokens[i + 1] || undefined;
      filePath = numstatTokens[i + 2] || '';
      i += 2;
    }
    if (!filePath) continue;
    const mapped = kindMap.get(filePath);
    files.push({
      path: filePath,
      ...(mapped?.previousPath || previousPath ? { previousPath: mapped?.previousPath ?? previousPath } : {}),
      kind: mapped?.kind ?? 'modified',
      additions: safeAdd,
      deletions: safeDel,
    });
  }

  const maxBytes = options?.maxDiffBytes ?? defaultMaxDiffBytes;
  const fullDiffText = repo
    .git(['show', '--root', '--format=', '--unified=3', '--no-ext-diff', '--no-textconv', fullSha])
    .toString('utf8');
  const diffTruncated = Buffer.byteLength(fullDiffText, 'utf8') > maxBytes;
  const diff = diffTruncated ? fullDiffText.slice(0, maxBytes) : fullDiffText;

  const addedSnippet = extractAddedCodeFromDiff(fullDiffText);
  const security = addedSnippet.trim()
    ? runSecurityGuard(addedSnippet, [])
    : { passed: true, score: 100, findings: [], referencedPaths: [], verifiedReferenceRate: 1 };

  const rawPatch = repo
    .git(['format-patch', '--stdout', '--root', '-1', fullSha])
    .toString('utf8');
  const patch = Buffer.byteLength(rawPatch, 'utf8') > maxPatchBytes
    ? rawPatch.slice(0, maxPatchBytes)
    : rawPatch;

  return {
    commit: {
      sha: commitSha.trim(),
      shortSha: shortSha.trim() || fullSha.slice(0, 8),
      subject: subject.trim(),
      body: body.trim(),
      authorName: authorName.trim(),
      authorEmail: authorEmail.trim(),
      committedAt: committedAt.trim(),
      unpushed: unpushedSet.has(fullSha),
      filesChanged: files.length,
      additions: totalAdditions,
      deletions: totalDeletions,
    },
    ...(firstParent ? { parentSha: firstParent } : {}),
    files,
    diff,
    diffTruncated,
    security,
    patch,
  };
}
