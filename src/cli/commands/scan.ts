import { isUtf8 } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync,
  realpathSync, type Stats,
} from 'node:fs';
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import type { CliCommandModule, CliSyncScanInput } from '../../contracts/cli-bridge';
import type { SecurityGuardFinding, SecurityGuardReport, StudioProjectFile } from '../../contracts/studio';
import { analyzeModuleArchitecture, extractApiEndpoints } from '../../server/studio/analyzers';
import { buildSecurityPatchedFile, runSecurityGuard } from '../../server/studio/security-guard';
import { cliApiRequest, detectLocalGitMeta, resolveOutputFormat, resolveWebEndpoint } from '../context';
import { formatScanOutput, writeSummaryFileIfRequested } from '../formatters';

const maxFileBytes = 120 * 1024;
const scanIgnored = new Set(['.git', 'node_modules', '.next', 'dist', 'build', 'coverage', 'data', '_local_archive']);
const scriptLanguages = new Map([
  ['.ts', 'typescript'], ['.tsx', 'typescript'], ['.js', 'javascript'], ['.jsx', 'javascript'],
  ['.mjs', 'javascript'], ['.py', 'python'],
]);
const scanLanguages = new Map([
  ...scriptLanguages, ['.md', 'markdown'], ['.json', 'json'], ['.yml', 'other'], ['.yaml', 'other'],
]);
const sourceLanguages = new Map([
  ...scriptLanguages, ['.mts', 'typescript'], ['.cts', 'typescript'], ['.cjs', 'javascript'],
  ['.go', 'go'], ['.rs', 'rust'], ['.vue', 'vue'], ['.svelte', 'svelte'],
]);
const documentLanguages = new Map([
  ['.md', 'markdown'], ['.json', 'json'], ['.yml', 'yaml'], ['.yaml', 'yaml'], ['.toml', 'toml'],
]);

// 命令行报告依赖原有的遍历顺序和文件上限，工作台按源码、文档两轮采集。
const scanCollection = {
  languageGroups: [scanLanguages], ignored: scanIgnored, maxFiles: 250, maxDirectoryFileBytes: maxFileBytes,
};
const studioCollection = {
  languageGroups: [sourceLanguages, documentLanguages],
  ignored: new Set([...scanIgnored, 'target', 'vendor', '.venv']), maxFiles: 400, maxDirectoryFileBytes: 80 * 1024,
};

function isWithin(relativePath: string) {
  return !isAbsolute(relativePath) && relativePath !== '..' && !relativePath.startsWith(`..${sep}`);
}

function isCanonical(path: string) {
  return relative(path, realpathSync.native(path)) === '';
}

function statWithoutLinks(path: string): Stats | undefined {
  const parent = dirname(path);
  if (parent !== path && !statWithoutLinks(parent)) return;
  const stat = lstatSync(path);
  return stat.isSymbolicLink() ? undefined : stat;
}

function readSource(absolute: string, path: string, language: string, before: Stats, byteLimit: number): StudioProjectFile | undefined {
  if (!before.isFile() || before.size > byteLimit) return;
  const descriptor = openSync(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || !isCanonical(absolute)) return;
    if (opened.size > byteLimit) return;
    const buffer = Buffer.alloc(opened.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = readSync(descriptor, buffer, size, buffer.length - size, size);
      if (!count) break;
      size += count;
    }
    if (size !== opened.size) throw new Error(`扫描期间文件大小发生变化，请重试：${path}`);
    const bytes = buffer.subarray(0, size);
    if (bytes.includes(0) || !isUtf8(bytes)) return;
    return { path, language, size, content: bytes.toString('utf8') };
  } finally {
    closeSync(descriptor);
  }
}

function repoCouldSupplyGit(root: string): boolean {
  const windows = process.platform === 'win32';
  const search = (process.env.PATH ?? '').split(delimiter);
  if (windows) search.unshift(root);
  for (const entry of search) {
    const directory = resolve(root, windows ? entry.replace(/^"|"$/g, '') : entry);
    const fromRoot = relative(root, directory);
    if (isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith(`..${sep}`)) continue;
    try {
      if ((windows ? ['git.exe', 'git.com', 'git.cmd', 'git.bat'] : ['git']).some(name =>
        lstatSync(join(directory, name), { throwIfNoEntry: false }))) return true;
    } catch { return true; }
  }
  return false;
}

function fallbackGitignoreMatcher(root: string): (relPath: string) => boolean {
  const ignoreFile = join(root, '.gitignore');
  if (!lstatSync(ignoreFile, { throwIfNoEntry: false })?.isFile()) return () => false;
  let raw: string;
  try { raw = readFileSync(ignoreFile, 'utf8'); } catch { return () => false; }
  const rules: { negated: boolean; regex: RegExp }[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const negated = line.startsWith('!');
    if (negated) line = line.slice(1).trim();
    if (!line) continue;
    const dirOnly = line.endsWith('/');
    const clean = line.replace(/^\/+|\/+$/g, '');
    if (!clean) continue;
    const anchored = line.startsWith('/') || clean.includes('/');
    const escaped = clean
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '__GLOBSTAR__')
      .replace(/\*/g, '[^/]*')
      .replace(/\?/g, '[^/]')
      .replaceAll('__GLOBSTAR__', '.*');
    const pattern = anchored
      ? `^${escaped}${dirOnly ? '(?:/.*)' : '(?:$|/.*)'}$`
      : `(?:^|/)${escaped}${dirOnly ? '(?:/.*)' : '(?:$|/.*)'}$`;
    rules.push({ negated, regex: new RegExp(pattern) });
  }
  return (relPath: string) => {
    let ignored = false;
    for (const rule of rules) {
      if (rule.regex.test(relPath)) ignored = !rule.negated;
    }
    return ignored;
  };
}

/** 在 Git 仓库内批量核对 .gitignore 规则；优先调用受信任 git check-ignore，无 git 环境回退本地规则匹配 */
function findGitIgnoredPaths(root: string, relPaths: string[]): Set<string> {
  const ignored = new Set<string>();
  if (!relPaths.length) return ignored;
  if (!repoCouldSupplyGit(root)) {
    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key) || /^GIT_CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)$/i.test(key)),
    );
    const check = spawnSync(
      'git',
      ['-C', root, '-c', 'core.fsmonitor=false', 'check-ignore', '-z', '--stdin'],
      {
        cwd: dirname(process.execPath),
        input: relPaths.join('\0') + '\0',
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3000,
        maxBuffer: 2 * 1024 * 1024,
        env: {
          ...cleanEnv,
          NODE_ENV: process.env.NODE_ENV ?? 'production',
          GIT_TERMINAL_PROMPT: '0',
          GIT_NO_LAZY_FETCH: '1',
          NoDefaultCurrentDirectoryInExePath: '1',
        } as NodeJS.ProcessEnv,
      },
    );
    if (check.status === 0 || check.status === 1) {
      if (check.stdout) {
        for (const item of check.stdout.split('\0')) {
          if (item) ignored.add(item.replaceAll('\\', '/'));
        }
      }
      return ignored;
    }
  }
  const matchFallback = fallbackGitignoreMatcher(root);
  for (const path of relPaths) {
    if (matchFallback(path)) ignored.add(path);
  }
  return ignored;
}

function collectSnapshot(targetPath: string, cwd: string, collection = scanCollection) {
  const isIgnored = (name: string) => collection.ignored.has(name.toLowerCase());
  const isHiddenDir = (name: string) => name.startsWith('.') && name.toLowerCase() !== '.github';
  const target = resolve(cwd, targetPath);
  const files: StudioProjectFile[] = [];
  if (/(?:^|[\\/])(?:\.git|git~1)(?:[\\/]|$)/i.test(target)) return { root: cwd, files };
  const stat = statWithoutLinks(target);
  if (!stat || !isCanonical(target)) return { root: cwd, files };
  // 目录导入先排除超限文件再计数；单文件读取沿用命令行的 120 KiB 上限。
  const byteLimit = stat.isDirectory() ? collection.maxDirectoryFileBytes : maxFileBytes;
  const directory = stat.isDirectory() ? target : dirname(target);
  let root = directory;
  let hasGitRoot = false;
  for (let parent = directory; ; parent = dirname(parent)) {
    const marker = lstatSync(join(parent, '.git'), { throwIfNoEntry: false });
    if (marker?.isDirectory() || marker?.isFile()) {
      root = parent;
      hasGitRoot = true;
      break;
    }
    if (!stat.isDirectory() && parent === cwd) root = parent;
    if (dirname(parent) === parent) break;
  }

  // 不对根目标 target 自身的文件夹名称（如名为 data / build 的仓库）误触发忽略规则；仅校验相对于仓库根的子路径段
  const scopeFromRoot = relative(root, target);
  const scopeSegments = scopeFromRoot && isWithin(scopeFromRoot) ? scopeFromRoot.split(sep).filter(Boolean) : [];
  if (scopeSegments.some(part => isIgnored(part) || isHiddenDir(part))) {
    return { root, files };
  }

  interface CandidateEntry {
    absolute: string;
    relPath: string;
    info: Stats;
    language: string;
  }

  function gatherCandidates(absolute: string, info: Stats, languages: ReadonlyMap<string, string>, out: CandidateEntry[]) {
    if (info.isSymbolicLink() || !isCanonical(absolute)) return;
    if (info.isDirectory()) {
      const entries = readdirSync(absolute, { withFileTypes: true });
      entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
      for (const entry of entries) {
        if (entry.isSymbolicLink() || isIgnored(entry.name)) continue;
        if (entry.isDirectory() && isHiddenDir(entry.name)) continue;
        if (!entry.isDirectory() && entry.name.startsWith('.')) continue;
        if (!entry.isDirectory() && !(entry.isFile() && languages.has(extname(entry.name).toLowerCase()))) continue;
        const child = join(absolute, entry.name);
        gatherCandidates(child, lstatSync(child), languages, out);
      }
    } else {
      const language = languages.get(extname(absolute).toLowerCase());
      if (!language) return;
      const relPath = relative(root, absolute).split(sep).join('/');
      out.push({ absolute, relPath, info, language });
    }
  }

  const groupedCandidates = collection.languageGroups.map(languages => {
    const list: CandidateEntry[] = [];
    gatherCandidates(target, stat, languages, list);
    return list;
  });

  const gitIgnored = hasGitRoot
    ? findGitIgnoredPaths(root, [...new Set(groupedCandidates.flatMap(group => group.map(item => item.relPath)))])
    : new Set<string>();

  for (const group of groupedCandidates) {
    if (files.length >= collection.maxFiles) break;
    for (const candidate of group) {
      if (files.length >= collection.maxFiles) break;
      if (gitIgnored.has(candidate.relPath)) continue;
      const file = readSource(candidate.absolute, candidate.relPath, candidate.language, candidate.info, byteLimit);
      if (file) files.push(file);
    }
  }
  return { root, files };
}

export function collectStudioFiles(targetPath = '.', cwd = process.cwd()): StudioProjectFile[] {
  return collectSnapshot(targetPath, cwd, studioCollection).files;
}

interface ScanOptions {
  diff?: boolean;
  endpoints?: boolean;
  mermaid?: boolean;
}

export function scanTarget(targetPath = '.', options: ScanOptions = {}, cwd = process.cwd()) {
  const { root, files } = collectSnapshot(targetPath, cwd);
  const repoName = basename(root) || root;
  const byLocation = new Map<string, SecurityGuardFinding>();
  const byPath = new Map<string, SecurityGuardReport['referencedPaths'][number]>();
  const diffs: NonNullable<Parameters<typeof formatScanOutput>[0]['diffs']> = [];

  for (const file of files) {
    const guard = runSecurityGuard(file.content, files);
    for (const finding of guard.findings) {
      const id = `${file.path}:${finding.id}`;
      byLocation.set(id, { ...finding, id, filePath: file.path });
    }
    for (const reference of guard.referencedPaths) byPath.set(reference.path, reference);
    if (options.diff && guard.findings.length && (file.language === 'typescript' || file.language === 'javascript')) {
      const { patchedContent, fixedRules } = buildSecurityPatchedFile(file);
      if (patchedContent !== file.content) {
        diffs.push({
          path: file.path, fixedRules,
          patch: createTwoFilesPatch('a/' + file.path, 'b/' + file.path, file.content, patchedContent),
        });
      }
    }
  }

  const findings = [...byLocation.values()];
  const referencedPaths = [...byPath.values()];
  const verifiedReferenceRate = referencedPaths.length
    ? Number((referencedPaths.filter(reference => reference.verified).length / referencedPaths.length).toFixed(2)) : 1;
  const weights = { high: 22, medium: 10, low: 4 };
  const penalty = findings.reduce((sum, finding) => sum + weights[finding.severity], 0)
    + Math.round((1 - verifiedReferenceRate) * 20);
  const report: SecurityGuardReport = {
    findings, referencedPaths, verifiedReferenceRate,
    score: Math.max(0, 100 - penalty), passed: !findings.some(finding => finding.severity === 'high'),
  };
  const endpoints = options.endpoints || options.mermaid ? extractApiEndpoints(files) : [];
  const architectureMermaid = options.mermaid ? analyzeModuleArchitecture(files, repoName, endpoints).mermaidFlowchart : undefined;
  return { root, repoName, scannedFiles: files.length, report, diffs, endpoints: options.endpoints ? endpoints : [], architectureMermaid };
}

const switches = new Set(['json', 'diff', 'endpoints', 'mermaid', 'push', 'fail-on-high']);
const valueFlags = new Set(['format', 'summary-file', 'web-url', 'token']);

function checkSummaryDestination(path: string, target: string) {
  if (!statWithoutLinks(dirname(path))?.isDirectory()) throw new Error('摘要目录不能是符号链接。');
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (!existing) return;
  if (!existing.isFile() || existing.nlink > 1) throw new Error('摘要目标必须是普通文件，不能是链接。');
  const fromTarget = relative(target, path);
  const language = scanLanguages.get(extname(path).toLowerCase());
  if (!fromTarget || (isWithin(fromTarget) && language && language !== 'markdown')) {
    throw new Error('摘要不能覆盖扫描目标的源码或配置，请另选 Markdown 文件。');
  }
}

export const scanCommand: CliCommandModule = {
  name: 'scan',
  summary: '静态扫描本地源码与引用路径，预览 AST 修复补丁，不执行或改写源码。',
  usage: [
    'repocare scan [目录或文件] [--diff] [--endpoints] [--mermaid] [--fail-on-high]',
    'repocare scan [目录或文件] [--json | --format <table|json|markdown|sarif|github>] [--summary-file <path>]',
    'repocare scan [目录或文件] --push [--web-url <url>] [--token <token>]',
    `默认扫描当前目录，最多读取 ${scanCollection.maxFiles} 个不超过 120 KiB 的文本文件；Diff 仅供审阅，不是验证回执。`,
    '--fail-on-high 仅在检出高危时阻断；JSON 和 Diff 可能包含原始凭证，Web 同步不发送源码片段或补丁。',
  ],
  async run({ flags, positionals }, ctx) {
    if (positionals.length > 1) throw new Error('scan 只接受一个目录或文件参数。');
    for (const [name, value] of Object.entries(flags)) {
      if (valueFlags.has(name)) {
        if (typeof value !== 'string' || !value.trim()) throw new Error(`选项 --${name} 需要参数值。`);
      } else if (!switches.has(name) || value !== true) {
        throw new Error(`不支持的扫描选项：--${name}，请查看 scan --help。`);
      }
    }
    const format = resolveOutputFormat(flags);
    const target = resolve(ctx.cwd, positionals[0] ?? '.');
    const { root, architectureMermaid, ...scan } = scanTarget(target, {
      diff: flags.diff === true, endpoints: flags.endpoints === true, mermaid: flags.mermaid === true,
    }, ctx.cwd);
    const result = { ...scan, mermaid: architectureMermaid };
    if (!result.scannedFiles) ctx.stderr('没有符合条件的文本文件，本次未检查任何源码。');
    if (result.scannedFiles === scanCollection.maxFiles) ctx.stderr(`扫描已达到 ${scanCollection.maxFiles} 个文件的上限，门禁结论仅针对本次快照。`);
    const summaryPath = flags['summary-file'];
    const destination = typeof summaryPath === 'string' ? summaryPath : ctx.env.GITHUB_STEP_SUMMARY;
    if (destination?.trim()) {
      const absolute = resolve(ctx.cwd, destination);
      checkSummaryDestination(absolute, target);
      await writeSummaryFileIfRequested(formatScanOutput(result, 'markdown'),
        typeof summaryPath === 'string' ? absolute : undefined, { ...ctx.env, GITHUB_STEP_SUMMARY: absolute });
    }
    if (flags.push) {
      const gitMeta = detectLocalGitMeta(root);
      const { webUrl, token } = resolveWebEndpoint(flags, ctx.env);
      const report: SecurityGuardReport = { ...result.report, findings: result.report.findings.map(
        ({ id, severity, rule, message, suggestion, filePath, line }) => ({ id, severity, rule, message, suggestion, filePath, line }),
      ) };
      const body = {
        action: 'sync-scan', repoUrl: gitMeta.repoUrl, repoName: result.repoName, branch: gitMeta.branch,
        commitSha: gitMeta.commitSha, scannedFiles: result.scannedFiles, report,
      } satisfies CliSyncScanInput;
      await cliApiRequest('/api/cli', { method: 'POST', webUrl, token, requireToken: true, body }, ctx);
      ctx.stderr(`扫描报告已同步至 RepoCare Web 工作台（${result.scannedFiles} 个文件）。`);
    }
    ctx.stdout(formatScanOutput(result, format));
    return flags['fail-on-high'] && !result.report.passed ? 1 : 0;
  },
};
