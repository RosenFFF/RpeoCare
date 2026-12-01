import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync,
  readSync, realpathSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { assertSafeRelativeRepoPath, assertSafeTargetWrite, detectLocalGitMeta } from '../context';
import {
  TUI_SLASH_COMMANDS, type TuiGitPulse, type TuiMentionedFile, type TuiPaletteCandidate,
  type TuiProjectMemory, type TuiSlashCommandSpec, type TuiTranscriptEntry,
} from './types';

const memoryPath = '.repocare/memory.md';
const memorySources = ['AGENTS.md', 'REPOCARE.md', 'CLAUDE.md', memoryPath];
const ignoredNames = new Set([
  '.git', 'node_modules', '.next', 'dist', 'build', 'coverage', 'data', '_local_archive',
  'output', 'test-results', 'package-lock.json',
]);
const sensitiveName = /secret|credential|private[-_]?key|^\.env(?:\.|$)|^\.(?:ssh|aws|netrc|npmrc)$|\.(?:pem|key|p12|pfx)$/i;
const languages = new Map(Object.entries({
  '.ts': 'typescript', '.tsx': 'typescript', '.js': 'javascript', '.jsx': 'javascript',
  '.mjs': 'javascript', '.cjs': 'javascript', '.py': 'python', '.rs': 'rust', '.go': 'go',
  '.java': 'java', '.md': 'markdown', '.mdx': 'markdown', '.json': 'json', '.css': 'css',
  '.yaml': 'yaml', '.yml': 'yaml', '.toml': 'toml', '.sh': 'shell',
}));
const mentionPattern = /(?:^|\s)@([A-Za-z0-9_./-]+\.[A-Za-z0-9]+)(?=\s|$|[，。,.!?:;])/g;
const noFollow = (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
type FileInfo = Pick<TuiMentionedFile, 'path' | 'language' | 'size'>;

/** 文件描述符绑定本次读取的对象，目录替换、文件增长与多字节截断都不能绕过字节预算。 */
function readWorkspaceText(cwd: string, path: string, byteLimit: number, allowPrefix = false) {
  try {
    const target = assertSafeTargetWrite(cwd, path);
    const before = lstatSync(target);
    if (!before.isFile() || (!allowPrefix && before.size > byteLimit)) return;
    const fd = openSync(target, constants.O_RDONLY | noFollow);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino ||
          relative(target, realpathSync.native(target)) || (!allowPrefix && stat.size > byteLimit)) return;
      const buffer = Buffer.alloc(Math.min(stat.size, byteLimit));
      let size = 0;
      while (size < buffer.length) {
        const count = readSync(fd, buffer, size, buffer.length - size, size);
        if (!count) break;
        size += count;
      }
      const bytes = buffer.subarray(0, size);
      if (bytes.includes(0) || (!allowPrefix && size !== fstatSync(fd).size)) return;
      const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: stat.size > size });
      return { content, size };
    } finally {
      closeSync(fd);
    }
  } catch {
    // 文件可能无权限、已被编辑器替换，或含有无效 UTF-8。
    return;
  }
}

export function loadProjectMemory(cwd: string): TuiProjectMemory {
  const sources: TuiProjectMemory['sources'] = [];
  const sections: { heading: string; body: string }[] = [];
  for (const path of memorySources) {
    const file = readWorkspaceText(cwd, path, 32 * 1024, true);
    if (!file) continue;
    const lines = file.content.match(/\n/g)?.length ?? 0;
    sources.push({ path, lineCount: lines + Number(Boolean(file.content) && !file.content.endsWith('\n')) });
    sections.push({
      heading: `[来源: ${path}]\n`,
      body: file.content.replace(/<!--[\s\S]*?(?:-->|$)/g, '').trim(),
    });
  }
  // 先为所有标题留位，避免较长的 AGENTS.md 挤掉后续来源。
  let remaining = 1600 - sections.reduce((sum, section) => sum + section.heading.length, 0)
    - Math.max(0, sections.length - 1) * 2;
  const share = Math.floor(remaining / Math.max(1, sections.length));
  const reserved = sections.map(({ body }) => Math.min(body.length, share));
  remaining -= reserved.reduce((sum, length) => sum + length, 0);
  const combinedExcerpt = sections.map(({ heading, body }, index) => {
    const extra = Math.min(remaining, body.length - reserved[index]);
    remaining -= extra;
    return heading + body.slice(0, reserved[index] + extra);
  }).join('\n\n');
  return { sources, combinedExcerpt };
}

export function appendProjectMemory(cwd: string, note: string): { path: string; lineCount: number } {
  const text = stripVTControlCharacters(note).replace(/[\r\n\t\u2028\u2029]+/g, ' ').replace(/\p{Cc}/gu, '').trim();
  if (!text || Array.from(text).length > 500) throw new Error('项目记忆须为 1 至 500 字的非空文本。');
  const target = assertSafeTargetWrite(cwd, memoryPath);
  mkdirSync(dirname(target), { recursive: true });
  assertSafeTargetWrite(cwd, memoryPath);
  const fd = openSync(target, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | noFollow, 0o600);
  try {
    const stat = fstatSync(fd);
    const current = lstatSync(target);
    if (!stat.isFile() || !current.isFile() || stat.ino !== current.ino || stat.dev !== current.dev ||
        relative(target, realpathSync.native(target))) throw new Error('项目记忆路径已变更。');
    // 只分块统计原文换行，追加时保留已有内容以及最后一行的边界。
    const buffer = Buffer.alloc(32 * 1024);
    let lines = 0;
    let offset = 0;
    let lastByte = -1;
    while (offset < stat.size) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
      if (!count) throw new Error('项目记忆在追加前已变更。');
      for (let index = 0; index < count; index++) if (buffer[index] === 10) lines++;
      lastByte = buffer[count - 1];
      offset += count;
    }
    const prefix = !offset ? '# RepoCare 项目本地记忆\n\n' : lastByte === 10 ? '' : '\n';
    const addition = `${prefix}- [${new Date().toISOString().slice(0, 10)}] ${text}\n`;
    writeFileSync(fd, addition, 'utf8');
    return { path: memoryPath, lineCount: lines + addition.split('\n').length - 1 };
  } finally {
    closeSync(fd);
  }
}

export function listMentionableFiles(cwd: string, limit = 400): FileInfo[] {
  const root = resolve(cwd);
  const files: FileInfo[] = [];
  const priorities = new Map(['src', 'desktop', 'scripts', 'docs'].map((name, index) => [name, index]));
  const capacity = Math.max(0, Math.floor(limit));
  function visit(directory: string) {
    const absolute = join(root, directory);
    if (!lstatSync(absolute).isDirectory() || relative(absolute, realpathSync.native(absolute))) return;
    const entries = readdirSync(absolute, { withFileTypes: true }).sort((a, b) => {
      const order = directory ? 0 : (priorities.get(a.name) ?? priorities.size) - (priorities.get(b.name) ?? priorities.size);
      return order || a.name.localeCompare(b.name, 'en');
    });
    for (const entry of entries) {
      if (files.length >= capacity) break;
      if (ignoredNames.has(entry.name.toLowerCase()) || sensitiveName.test(entry.name) ||
          entry.isSymbolicLink() || entry.name.includes('\\')) continue;
      try {
        const path = assertSafeRelativeRepoPath(directory ? directory + '/' + entry.name : entry.name);
        if (entry.isDirectory()) visit(path);
        else if (entry.isFile()) {
          const language = languages.get(extname(path).toLowerCase());
          if (!language) continue;
          const stat = lstatSync(join(root, path));
          if (stat.isFile()) files.push({ path, language, size: stat.size });
        }
      } catch {
        // 单个失效条目不影响其他可引用文件。
      }
    }
  }
  try {
    if (capacity > 0) visit('');
  } catch {
    // 工作区关闭或不可读时，补全面板仍可显示已收集的条目。
  }
  return files;
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
}

function fileMatchRank(path: string, query: string): number {
  const lower = path.toLowerCase();
  if (basename(lower).startsWith(query)) return 0;
  if (lower.includes(query)) return 1;
  let offset = 0;
  for (const char of query) {
    const index = lower.indexOf(char, offset);
    if (index < 0) return Infinity;
    offset = index + char.length;
  }
  return 2;
}

export function rankFileMentions(files: FileInfo[], query: string, limit = 12): TuiPaletteCandidate[] {
  const term = query.trim().replace(/^@/, '').toLowerCase();
  const ranked = term ? files.map(file => ({ file, rank: fileMatchRank(file.path, term) }))
    .filter(match => Number.isFinite(match.rank))
    .sort((a, b) => a.rank - b.rank || a.file.path.length - b.file.path.length)
    .map(match => match.file) : files;
  return ranked.slice(0, Math.max(0, limit)).map(file => ({
    kind: 'file', value: file.path, label: '@' + file.path, hint: file.language, description: formatBytes(file.size),
  }));
}

export function rankSlashCommands(query: string, commands: readonly TuiSlashCommandSpec[] = TUI_SLASH_COMMANDS): TuiPaletteCandidate[] {
  const term = query.trim().replace(/^\//, '').toLowerCase();
  return commands.map(spec => {
    const name = spec.command.replace(/^\//, '').toLowerCase();
    const summary = spec.summary.toLowerCase();
    const rank = name.startsWith(term) ? 0 : summary.startsWith(term) ? 1 :
      name.includes(term) || summary.includes(term) ? 2 : Infinity;
    return { spec, rank };
  }).filter(match => Number.isFinite(match.rank)).sort((a, b) => a.rank - b.rank).map(({ spec }) => ({
    kind: 'slash', value: spec.command, label: spec.command, hint: spec.argHint ?? '', description: spec.summary,
  }));
}

export function extractPromptMentions(prompt: string, cwd: string): {
  cleanedPrompt: string; mentionedPaths: string[]; extraFiles: TuiMentionedFile[];
} {
  const extraFiles: TuiMentionedFile[] = [];
  const seen = new Set<string>();
  for (const match of prompt.matchAll(mentionPattern)) {
    let path: string;
    try {
      path = assertSafeRelativeRepoPath(match[1]);
    } catch {
      continue;
    }
    if (seen.has(path) || path.split('/').some(name => sensitiveName.test(name))) continue;
    seen.add(path);
    const file = readWorkspaceText(cwd, path, 60 * 1024);
    if (!file) continue;
    extraFiles.push({ path, language: languages.get(extname(path).toLowerCase()) ?? 'text', ...file });
    if (extraFiles.length === 8) break;
  }
  return { cleanedPrompt: prompt.trim(), mentionedPaths: extraFiles.map(file => file.path), extraFiles };
}

export function readGitWorkingPulse(cwd: string): TuiGitPulse {
  const meta = detectLocalGitMeta(cwd);
  const status = spawnSync('git', ['status', '--porcelain=v1', '-uall'], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 2500,
  });
  const isGitRepo = status.status === 0;
  const pulse: TuiGitPulse = {
    ...meta,
    isGitRepo,
    branch: isGitRepo ? (meta.branch ?? 'HEAD') : 'none',
    shortSha: meta.commitSha?.slice(0, 7) ?? '',
    stagedCount: 0,
    modifiedCount: 0,
    untrackedCount: 0,
  };
  if (!isGitRepo) return pulse;
  for (const line of status.stdout.split('\n')) {
    if (line.startsWith('??')) pulse.untrackedCount++;
    else if (line.length >= 3 && !line.startsWith('!!')) {
      if (line[0] !== ' ') pulse.stagedCount++;
      if (line[1] !== ' ') pulse.modifiedCount++;
    }
  }
  return pulse;
}

export function readGitDiffPreview(cwd: string, options?: { staged?: boolean; maxLines?: number }): {
  summary: string; diffText: string; changedFiles: number;
} {
  const scope = options?.staged ? '暂存区' : '工作区';
  const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', ...(options?.staged ? ['--staged'] : [])];
  const settings = { cwd, encoding: 'utf8', windowsHide: true, timeout: 2500 } as const;
  const result = spawnSync('git', args, settings);
  const overflow = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS';
  if (!overflow && result.status !== 0) return { summary: `无法读取${scope} Git 差异。`, diffText: '', changedFiles: 0 };
  if (!result.stdout) return { summary: `${scope}暂无可预览的差异。`, diffText: '', changedFiles: 0 };
  const lines = result.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
  let changedFiles = lines.filter(line => /^diff --(?:git|cc|combined) /.test(line)).length;
  if (overflow) {
    // 补丁超过进程缓冲区时，按 NUL 分隔的路径单独统计整份差异。
    const names = spawnSync('git', [...args, '--name-only', '-z'], settings);
    if (names.status === 0) changedFiles = names.stdout.split('\0').length - 1;
  }
  const preview = lines.slice(0, Math.max(0, options?.maxLines ?? 120));
  const clipped = overflow || preview.length < lines.length ? `（仅显示前 ${preview.length} 行）` : '';
  return { summary: `${scope}涉及 ${changedFiles} 个文件${clipped}。`, diffText: preview.join('\n'), changedFiles };
}

export function readGitChangedPaths(cwd: string, limit = 60): { status: string; path: string }[] {
  const status = spawnSync('git', ['-C', cwd, 'status', '--porcelain=v1', '-uall'], {
    cwd: dirname(process.execPath), encoding: 'utf8', windowsHide: true, timeout: 2500,
  });
  if (status.status !== 0 || !status.stdout) return [];
  const items: { status: string; path: string }[] = [];
  for (const rawLine of status.stdout.split(/\r?\n/)) {
    if (rawLine.length < 4 || rawLine.startsWith('!!')) continue;
    const code = rawLine.slice(0, 2);
    const rawPath = rawLine.slice(3).trim().replace(/^"(.*)"$/, '$1');
    const arrowIdx = rawPath.indexOf(' -> ');
    const finalPath = arrowIdx >= 0 ? rawPath.slice(arrowIdx + 4) : rawPath;
    if (finalPath) items.push({ status: code.trim() || 'M', path: finalPath });
    if (items.length >= limit) break;
  }
  return items;
}

function sanitizeShellOutput(raw: string, truncated: boolean): string {
  // 保留正文换行和缩进，移除切屏、光标移动、退格和其余终端控制字符。
  let output = stripVTControlCharacters(raw.replace(/\r\n/g, '\n')).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  const suffix = '\n…（输出已截断）';
  if (output.length > 16_000 || truncated) output = output.slice(0, 16_000 - suffix.length) + suffix;
  return output;
}

function killProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true, stdio: 'ignore', timeout: 5000,
    });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try { process.kill(pid, 'SIGKILL'); } catch { /* 进程已退出 */ }
    }
  }
}

export function runShellPassthrough(command: string, cwd: string, env?: NodeJS.ProcessEnv, timeoutMs = 15_000): {
  command: string; exitCode: number; output: string; durationMs: number;
} {
  const start = Date.now();
  const windows = process.platform === 'win32';
  const result = spawnSync(windows ? 'cmd.exe' : '/bin/sh', windows ? ['/d', '/s', '/c', `"${command}"`] : ['-c', command], {
    cwd, env, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: windows, timeout: timeoutMs,
    killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  const diagnostic = code === 'ETIMEDOUT' ? '命令执行超时。' : code === 'ENOBUFS' ? '' : result.error?.message;
  const raw = [result.stdout, result.stderr, diagnostic].filter(Boolean).join('\n');
  const output = sanitizeShellOutput(raw, code === 'ENOBUFS');
  return { command, exitCode: result.status ?? (code === 'ETIMEDOUT' ? 124 : 1), output, durationMs: Date.now() - start };
}

/** 异步可中断 Shell 执行器：支持 Esc / Ctrl+C 立即通过 AbortSignal 终止慢命令整棵子进程树 */
export function runShellPassthroughAsync(
  command: string,
  cwd: string,
  options?: { env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal },
): Promise<{
  command: string; exitCode: number; output: string; durationMs: number; aborted?: boolean;
}> {
  const start = Date.now();
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const signal = options?.signal;
  if (signal?.aborted) {
    return Promise.resolve({
      command, exitCode: 130, output: '命令在启动前已中断。', durationMs: 0, aborted: true,
    });
  }

  return new Promise(resolveRun => {
    const windows = process.platform === 'win32';
    const child = spawn(
      windows ? 'cmd.exe' : '/bin/sh',
      windows ? ['/d', '/s', '/c', `"${command}"`] : ['-c', command],
      {
        cwd,
        env: options?.env ?? process.env,
        windowsHide: true,
        windowsVerbatimArguments: windows,
        detached: !windows,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    const maxBytes = 64 * 1024;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let overflowed = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const pushChunk = (target: Buffer[], chunk: Buffer) => {
      if (totalBytes >= maxBytes) {
        overflowed = true;
        return;
      }
      const slice = chunk.length > maxBytes - totalBytes ? chunk.subarray(0, maxBytes - totalBytes) : chunk;
      target.push(slice);
      totalBytes += slice.length;
      if (slice.length < chunk.length) overflowed = true;
    };

    child.stdout?.on('data', (chunk: Buffer) => pushChunk(stdoutChunks, chunk));
    child.stderr?.on('data', (chunk: Buffer) => pushChunk(stderrChunks, chunk));

    const onAbort = () => {
      if (settled) return;
      aborted = true;
      killProcessTree(child.pid);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killProcessTree(child.pid);
    }, timeoutMs);

    const finalize = (code: number | null, errMessage?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      const diagnostic = aborted
        ? '命令已被用户中断。'
        : timedOut
          ? '命令执行超时。'
          : errMessage;
      const raw = [stdout, stderr, diagnostic].filter(Boolean).join('\n');
      const output = sanitizeShellOutput(raw, overflowed);
      const exitCode = aborted ? 130 : timedOut ? 124 : (code ?? 1);
      resolveRun({ command, exitCode, output, durationMs: Date.now() - start, ...(aborted ? { aborted: true } : {}) });
    };

    child.once('error', error => finalize(1, error.message));
    child.once('close', code => finalize(code));
  });
}

export function compactConversationHistory(entries: TuiTranscriptEntry[]): {
  summaryMarkdown: string; compactedHistory: { role: 'user' | 'assistant'; content: string }[];
} {
  const questions = new Set<string>();
  const mentions = new Set<string>();
  const verified = new Set<string>();
  const conclusions = new Set<string>();
  function excerpt(text: string, length: number) {
    const line = stripVTControlCharacters(text).replace(/\s+/g, ' ').trim();
    return line.length > length ? line.slice(0, length - 1) + '…' : line;
  }
  for (const entry of entries) {
    for (const path of entry.mentionedFiles ?? []) mentions.add(path);
    for (const path of entry.verifiedFiles ?? []) verified.add(path);
    if (entry.role === 'user') {
      for (const match of entry.content.matchAll(mentionPattern)) mentions.add(match[1]);
      const question = excerpt(entry.content, 160);
      if (question) questions.add(question);
    } else if (entry.role === 'assistant') {
      const finding = excerpt(entry.content, 240);
      if (finding) conclusions.add(finding);
    }
  }
  // 摘要只引用历史记录；已核验路径只取工具链回填的 verifiedFiles。
  function bullets(items: Set<string>, count: number, prefix = '') {
    return Array.from(items).slice(-count).map(item => `- ${prefix}${excerpt(item, 240)}`).join('\n') || '- 暂无记录';
  }
  const topics = bullets(questions, 6);
  const summaryMarkdown = [
    '### 已探讨的核心问题\n' + topics,
    '### 涉及的 @文件\n' + bullets(mentions, 12, '@'),
    '### 已核验源码\n' + bullets(verified, 12),
    '### 关键分析结论摘录\n' + bullets(conclusions, 5),
  ].join('\n\n');
  return { summaryMarkdown, compactedHistory: [
    { role: 'user', content: '请继续跟进以下维护问题。\n' + topics },
    { role: 'assistant', content: summaryMarkdown },
  ] };
}
