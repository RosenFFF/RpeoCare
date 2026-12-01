import { isUtf8 } from 'node:buffer';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, type Dirent,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type {
  LocalCommandExecutionStep,
  LocalPairedVerificationInput,
  LocalPairedVerificationRecord,
  LocalVerificationCandidateCommand,
  LocalVerificationDiscovery,
  LocalVerificationEcosystem,
  LocalVerificationFramework,
  LocalVerificationIsolationMode,
  LocalVerificationPreference,
} from '../../contracts/local-dev';
import type { VerificationContext, VerificationEcosystem, VerificationFramework } from '../../contracts/maintenance-verification';
import type { ReproductionJob } from '../../contracts/workbench';
import { assessVerification, verificationCoverage, verificationDecision } from '../../shared/lib/maintenance-verification';
import { cachedSchema } from '../audit/schema';
import { db } from '../audit/store';
import { inspectLocalContributionContract } from './contribution-contract';
import { buildLocalPatchBundle } from './controlled-write';
import { locateFile, openRepository, safePath, workingText } from './git-tree';
import { parseLocalTestCommand, type ParsedLocalTestCommand } from './test-command-policy';

type Repository = ReturnType<typeof openRepository>;
type ParsedCommand = ParsedLocalTestCommand;

const executionDisclaimer = '默认在宿主机独立临时 Git 工作树执行受控白名单测试命令（非断网容器沙箱），不改动当前工作目录；如本机已安装 Docker，可切换为「Docker 断网容器（--network=none）」以获得进程与网络双隔离。';

const verificationDb = cachedSchema(db, database => {
  database.exec(`
    CREATE TABLE IF NOT EXISTS local_verifications (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, root_path TEXT NOT NULL,
      created_at TEXT NOT NULL, state TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS local_verifications_owner_root_time
      ON local_verifications(owner, root_path, created_at DESC);
    CREATE INDEX IF NOT EXISTS local_verifications_owner_time
      ON local_verifications(owner, created_at DESC);
    CREATE TABLE IF NOT EXISTS local_verification_prefs (
      owner TEXT NOT NULL,
      root_path TEXT NOT NULL,
      state TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (owner, root_path)
    );
  `);
});

let cachedDockerProbe: { available: boolean; reason?: string; version?: string; checkedAt: number } | null = null;

/** 重置本机 Docker 探测缓存（供测试使用）。 */
export function resetLocalDockerProbeCache() {
  cachedDockerProbe = null;
}

/** 轻量异步探测本机 Docker 守护进程是否可用（2.5s 短超时 + 20s 短期缓存，绝不阻塞主流程）。 */
export async function probeLocalDockerAvailability(): Promise<{ available: boolean; reason?: string; version?: string }> {
  if (process.env.REPOCARE_LOCAL_DOCKER_FORCE_UNAVAILABLE === 'true') {
    return { available: false, reason: '当前环境已配置禁用本机 Docker 隔离探针。' };
  }
  const now = Date.now();
  if (cachedDockerProbe && now - cachedDockerProbe.checkedAt < 20_000) {
    return {
      available: cachedDockerProbe.available,
      ...(cachedDockerProbe.reason ? { reason: cachedDockerProbe.reason } : {}),
      ...(cachedDockerProbe.version ? { version: cachedDockerProbe.version } : {}),
    };
  }

  const outcome = await new Promise<{ available: boolean; reason?: string; version?: string }>(resolveProbe => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (res: { available: boolean; reason?: string; version?: string }) => {
      if (settled) return;
      settled = true;
      resolveProbe(res);
    };
    let child;
    try {
      child = spawn('docker', ['info', '--format', '{{.ServerVersion}}'], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      finish({ available: false, reason: '未在系统 PATH 中检测到 docker 命令。' });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 忽略竞态 */ }
      finish({ available: false, reason: '连接本机 Docker 守护进程超时（2.5s），请确认 Docker Desktop / dockerd 已启动。' });
    }, 2500);
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', () => {
      clearTimeout(timer);
      finish({ available: false, reason: '未在本机检测到可用的 Docker CLI。' });
    });
    child.on('close', code => {
      clearTimeout(timer);
      const ver = stdout.trim();
      if (code === 0 && ver) {
        finish({ available: true, version: ver });
      } else {
        const hint = stderr.trim().split(/\r?\n/)[0]?.slice(0, 140);
        finish({ available: false, reason: hint ? `Docker 守护进程未就绪：${hint}` : 'Docker 守护进程未运行或当前用户无访问权限。' });
      }
    });
  });

  cachedDockerProbe = { ...outcome, checkedAt: Date.now() };
  return outcome;
}

function canonicalRepoPath(rootPath: string): string {
  try {
    return realpathSync(resolve(rootPath));
  } catch {
    return resolve(rootPath);
  }
}

/** 读取指定仓库上次记住的本机双版对照验证命令与隔离偏好。 */
export function getLocalVerificationPreference(owner: string, rootPath: string): LocalVerificationPreference | null {
  if (!owner || !rootPath) return null;
  const canonical = canonicalRepoPath(rootPath);
  const row = verificationDb()
    .prepare('SELECT state FROM local_verification_prefs WHERE owner = ? AND root_path IN (?, ?) ORDER BY updated_at DESC LIMIT 1')
    .get(owner, canonical, resolve(rootPath)) as { state: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.state) as LocalVerificationPreference;
  } catch {
    return null;
  }
}

/** 按仓库持久化本机双版对照验证命令与隔离偏好。 */
export function saveLocalVerificationPreference(
  owner: string,
  rootPath: string,
  pref: Omit<LocalVerificationPreference, 'updatedAt'>,
): LocalVerificationPreference {
  const canonical = canonicalRepoPath(rootPath);
  const updatedAt = new Date().toISOString();
  const value: LocalVerificationPreference = { ...pref, updatedAt };
  verificationDb()
    .prepare(
      `INSERT INTO local_verification_prefs (owner, root_path, state, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(owner, root_path) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
    )
    .run(owner, canonical, JSON.stringify(value), updatedAt);
  return value;
}

function stemOfPath(filePath: string): string {
  const base = basename(filePath)
    .replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/i, '')
    .replace(/\.[cm]?[jt]sx?$/i, '')
    .replace(/^test_/i, '')
    .replace(/_test\.py$/i, '')
    .replace(/\.py$/i, '')
    .replace(/_test\.go$/i, '')
    .replace(/\.go$/i, '')
    .replace(/\.rs$/i, '');
  return base.toLowerCase();
}

function defaultRunnerCommandForTestFile(rootPath: string, testFile: string): string | null {
  if (/\.(?:mjs|cjs|js)$/i.test(testFile)) return `node --test ${testFile}`;
  if (/\.(?:[cm]?tsx?)$/i.test(testFile)) {
    try {
      const pkg = JSON.parse(readFileSync(join(rootPath, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (deps.vitest && !deps.tsx) return `npx vitest run ${testFile}`;
    } catch { /* 默认使用 tsx --test */ }
    return `npx tsx --test ${testFile}`;
  }
  if (/\.py$/i.test(testFile)) return `pytest ${testFile}`;
  if (/_test\.go$/i.test(testFile)) {
    const dir = dirname(testFile).replace(/\\/g, '/');
    return dir === '.' ? 'go test .' : `go test ./${dir}`;
  }
  if (/\.rs$/i.test(testFile)) {
    const norm = testFile.replace(/\\/g, '/');
    const integrationMatch = /^tests\/([A-Za-z0-9_-]+)\.rs$/i.exec(norm);
    return integrationMatch ? `cargo test --test ${integrationMatch[1]}` : 'cargo test';
  }
  return null;
}

function findRelatedChangedPaths(rootPath: string, testFile: string, changedPaths: string[]): string[] {
  if (!changedPaths.length) return [];
  const testStem = stemOfPath(testFile);
  let content = '';
  try {
    const located = locateFile(rootPath, testFile);
    if (located && located.stat.size <= 64 * 1024) content = workingText(located, 64 * 1024);
  } catch { /* 忽略不可读测试文本 */ }

  return changedPaths.filter(changed => {
    if (changed === testFile) return true;
    const withoutExt = changed.replace(/\.[a-z0-9]+$/i, '');
    const baseWithExt = basename(changed);
    const changedStem = stemOfPath(changed);
    if (changedStem && testStem && changedStem === testStem) return true;
    if (content && (content.includes(changed) || content.includes(withoutExt) || content.includes(baseWithExt))) {
      return true;
    }
    return false;
  });
}

export function discoverLocalVerificationPlan(
  rootPath: string,
  changedPaths?: string[],
  owner?: string,
): LocalVerificationDiscovery {
  try {
    const repo = openRepository(rootPath);
    const headSha = readHead(repo);
    const branch = readBranch(repo, headSha);
    const repoName = basename(repo.root) || repo.root;
    const normalizedChanged = changedPaths !== undefined
      ? [...new Set(changedPaths.map(item => safePath(item)))]
      : [...new Set(changedEntries(repo).map(item => item.path))];
    const currentDiffFingerprint = makeDiffFingerprint(repo.root, repo, normalizedChanged);
    const savedPreference = owner ? getLocalVerificationPreference(owner, repo.root) : null;

    const ciContract = inspectLocalContributionContract(repo.root, {
      changedPaths: normalizedChanged,
      repository: repo,
    });
    const ciCandidates: LocalVerificationCandidateCommand[] = [];
    for (const item of ciContract.ciCandidateCommands) {
      try {
        ciCandidates.push({
          ...candidateFromCommand(item.command, 'ci-workflow', [item.workflowFile]),
          label: `CI (${basename(item.workflowFile)})`,
        });
      } catch {
        // 跳过不符合白名单的条目
      }
    }

    const scripts = [
      ...scriptCandidates(repo.root),
      ...polyglotManifestCandidates(repo.root),
    ];
    const testFiles = discoverTestFiles(repo.root).slice(0, 40);
    const recommendedCandidates: LocalVerificationCandidateCommand[] = [];
    const runnerCandidates: LocalVerificationCandidateCommand[] = [];

    for (const testFile of testFiles) {
      const cmd = defaultRunnerCommandForTestFile(repo.root, testFile);
      if (!cmd) continue;
      let candidate: LocalVerificationCandidateCommand;
      try {
        const related = findRelatedChangedPaths(repo.root, testFile, normalizedChanged);
        const fallbackSource: LocalVerificationCandidateCommand['source'] = /_test\.go$/i.test(testFile)
          ? 'go-module'
          : /\.rs$/i.test(testFile)
            ? 'cargo-manifest'
            : 'test-directory';
        candidate = candidateFromCommand(
          cmd,
          related.length > 0 ? 'recommended-test-file' : fallbackSource,
          related.length > 0 ? related : [testFile],
        );
      } catch {
        continue;
      }
      if (candidate.source === 'recommended-test-file') recommendedCandidates.push(candidate);
      else runnerCandidates.push(candidate);
    }

    const seen = new Set<string>();
    const candidates: LocalVerificationCandidateCommand[] = [];
    for (const item of [...recommendedCandidates, ...ciCandidates, ...scripts, ...runnerCandidates]) {
      if (seen.has(item.command)) continue;
      seen.add(item.command);
      candidates.push(item);
    }

    const recommendedRegressionCommands = [
      ...recommendedCandidates.map(item => item.command),
      ...ciCandidates.map(item => item.command),
      ...runnerCandidates.map(item => item.command),
    ].slice(0, 4);

    if (!candidates.length) {
      return {
        available: false,
        reason: '未在仓库中探测到受控测试脚本或可识别的测试文件。',
        rootPath: repo.root,
        repoName,
        branch,
        headSha,
        changedPaths: normalizedChanged,
        currentDiffFingerprint,
        executionDisclaimer,
        ...(savedPreference ? { savedPreference } : {}),
        candidates: [],
        recommendedRegressionCommands: [],
      };
    }

    return {
      available: true,
      rootPath: repo.root,
      repoName,
      branch,
      headSha,
      changedPaths: normalizedChanged,
      currentDiffFingerprint,
      executionDisclaimer,
      ...(savedPreference ? { savedPreference } : {}),
      candidates,
      recommendedRegressionCommands,
    };
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : '无法探测本机仓库测试计划。',
      rootPath,
      repoName: basename(rootPath) || rootPath,
      branch: '',
      headSha: '',
      changedPaths: changedPaths ?? [],
      executionDisclaimer,
      candidates: [],
      recommendedRegressionCommands: [],
    };
  }
}

function resolveExecutableSpawn(worktreeDir: string, parsed: ParsedCommand): { file: string; args: string[] } {
  const [exe, ...rest] = parsed.tokens;
  const lower = exe.toLowerCase();
  if (lower === 'node') {
    return { file: process.execPath, args: rest };
  }
  if ((lower === 'npx' && rest[0] === 'tsx') || lower === 'tsx') {
    const tsxArgs = lower === 'npx' ? rest.slice(1) : rest;
    for (const base of [worktreeDir, process.cwd()]) {
      const cli = join(base, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      if (existsSync(cli)) return { file: process.execPath, args: [cli, ...tsxArgs] };
    }
  }
  if ((lower === 'npx' && rest[0] === 'vitest') || lower === 'vitest') {
    const vitestArgs = lower === 'npx' ? rest.slice(1) : rest;
    for (const base of [worktreeDir, process.cwd()]) {
      const cli = join(base, 'node_modules', 'vitest', 'vitest.mjs');
      if (existsSync(cli)) return { file: process.execPath, args: [cli, ...vitestArgs] };
    }
  }
  if (lower === 'npm') {
    const candidates = [
      join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
      join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ];
    for (const cli of candidates) {
      if (existsSync(/*turbopackIgnore: true*/ cli)) return { file: process.execPath, args: [cli, ...rest] };
    }
  }
  return { file: exe, args: rest };
}

function classifyStepFailure(
  exitCode: number | null,
  timedOut: boolean,
  aborted: boolean,
  stdout: string,
  stderr: string,
): LocalCommandExecutionStep['failureKind'] {
  if (aborted) return 'aborted';
  if (timedOut) return 'timeout';
  if (exitCode === 0) return undefined;
  const combined = `${stdout}\n${stderr}`;
  if (/Cannot find module|ERR_MODULE_NOT_FOUND|ModuleNotFoundError|ImportError|no required module provides|cannot find package|failed to select a version/i.test(combined)) {
    return 'dependencies';
  }
  if (/No tests found|collected 0 items|ERR_TEST_FAILURE.*cannot find|\[build failed\]|could not compile|no test files/i.test(combined)) {
    return 'collection';
  }
  if (exitCode === null) return 'sandbox';
  return 'assertion';
}

const ISOLATED_ENV_ALLOWLIST = [
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'SystemDrive',
  'LANG',
  'LC_ALL',
  'VIRTUAL_ENV',
  'CONDA_PREFIX',
  'PYTHONPATH',
  'GOPATH',
  'GOROOT',
  'GOCACHE',
  'GOMODCACHE',
  'CARGO_HOME',
  'RUSTUP_HOME',
] as const;

function buildIsolatedSubprocessEnv(isolatedHome: string): NodeJS.ProcessEnv {
  const appdata = join(isolatedHome, 'appdata');
  const localappdata = join(isolatedHome, 'localappdata');
  const isolatedTmp = join(isolatedHome, 'tmp');
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    CI: '1',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    PYTHONDONTWRITEBYTECODE: '1',
    GIT_TERMINAL_PROMPT: '0',
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    APPDATA: appdata,
    LOCALAPPDATA: localappdata,
    TMP: isolatedTmp,
    TEMP: isolatedTmp,
    TMPDIR: isolatedTmp,
    npm_config_userconfig: join(isolatedHome, '.npmrc'),
  };
  for (const key of ISOLATED_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

function runIsolatedCommand(
  worktreeDir: string,
  parsed: ParsedCommand,
  role: 'target' | 'regression',
  isolatedHome: string,
  signal?: AbortSignal,
): Promise<LocalCommandExecutionStep> {
  return new Promise(resolveStep => {
    const started = Date.now();
    const { file, args } = resolveExecutableSpawn(worktreeDir, parsed);
    const env = buildIsolatedSubprocessEnv(isolatedHome);

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      const durationMs = Math.max(1, Date.now() - started);
      const stdoutExcerpt = stdout.slice(0, excerptLimit);
      const stderrExcerpt = stderr.slice(0, excerptLimit);
      const ok = !timedOut && !aborted && exitCode === 0;
      resolveStep({
        role,
        command: parsed.command,
        exitCode,
        ok,
        timedOut,
        aborted,
        durationMs,
        stdoutExcerpt,
        stderrExcerpt,
        failureKind: classifyStepFailure(exitCode, timedOut, aborted, stdoutExcerpt, stderrExcerpt),
      });
    };

    if (signal?.aborted) {
      aborted = true;
      finish(null);
      return;
    }

    let child;
    try {
      child = spawn(file, args, {
        cwd: worktreeDir,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      stderr = error instanceof Error ? error.message : String(error);
      finish(null);
      return;
    }

    const terminateProcessTree = () => {
      if (process.platform === 'win32' && child.pid) {
        try {
          spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
            timeout: 5_000,
          });
        } catch { /* 忽略进程树已退出竞态 */ }
      }
      try { child.kill('SIGKILL'); } catch { /* 忽略退出竞态 */ }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree();
    }, 45_000);

    const onAbort = () => {
      aborted = true;
      terminateProcessTree();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < excerptLimit) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < excerptLimit) stderr += chunk.toString('utf8');
    });
    child.on('error', error => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      stderr += (stderr ? '\n' : '') + error.message;
      finish(null);
    });
    child.on('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      finish(code);
    });
  });
}

function linkSharedDependencies(hostRoot: string, isolatedDir: string): string[] {
  const createdLinks: string[] = [];
  for (const name of ['node_modules', '.venv']) {
    const source = join(/*turbopackIgnore: true*/ hostRoot, name);
    const target = join(/*turbopackIgnore: true*/ isolatedDir, name);
    try {
      const stat = lstatSync(source, { throwIfNoEntry: false });
      if (!stat?.isDirectory() || lstatSync(target, { throwIfNoEntry: false })) continue;
      symlinkSync(realpathSync(/*turbopackIgnore: true*/ source), target, process.platform === 'win32' ? 'junction' : 'dir');
      createdLinks.push(target);
    } catch {
      // 共享依赖链接失败时不阻断无外部依赖测试执行。
    }
  }
  return createdLinks;
}

function removeLinkSafely(linkPath: string): boolean {
  const before = lstatSync(linkPath, { throwIfNoEntry: false });
  if (!before) return true;
  if (!before.isSymbolicLink()) return false;
  try {
    unlinkSync(linkPath);
  } catch { /* Windows 目录 junction 需使用 rmdirSync 解绑 */ }
  if (lstatSync(linkPath, { throwIfNoEntry: false })) {
    try {
      rmdirSync(linkPath);
    } catch { /* 解绑失败时交由二次状态校验拦截 */ }
  }
  return !lstatSync(linkPath, { throwIfNoEntry: false });
}

function applyCandidateWorkingChanges(
  hostRoot: string,
  candidateDir: string,
  changes: ReturnType<typeof changedEntries>,
  explicitPaths?: string[],
) {
  if (explicitPaths?.length) {
    const renameMap = new Map(changes.filter(c => c.previousPath).map(c => [c.path, c.previousPath!]));
    for (const relPath of explicitPaths) {
      const prev = renameMap.get(relPath);
      if (prev) rmSync(join(candidateDir, prev), { force: true });
      const located = locateFile(hostRoot, relPath);
      const destination = join(candidateDir, relPath);
      if (!located) {
        rmSync(destination, { force: true });
        continue;
      }
      if (located.stat.isSymbolicLink() || !located.stat.isFile()) {
        throw new Error(`无法同步非常规文件到临时验证工作树：${relPath}`);
      }
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(located.target, destination);
    }
    return;
  }

  for (const change of changes) {
    if (change.previousPath) {
      rmSync(join(candidateDir, change.previousPath), { force: true });
    }
    const destination = join(candidateDir, change.path);
    if (change.kind === 'deleted') {
      rmSync(destination, { force: true });
      continue;
    }
    const located = locateFile(hostRoot, change.path);
    if (!located) {
      rmSync(destination, { force: true });
      continue;
    }
    if (located.stat.isSymbolicLink() || !located.stat.isFile()) continue;
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(located.target, destination);
  }
}

function dockerImageForEcosystem(ecosystem: LocalVerificationEcosystem): string {
  switch (ecosystem) {
    case 'python':
      return process.env.REPOCARE_LOCAL_DOCKER_IMAGE_PYTHON || 'python:3.12-slim';
    case 'go':
      return process.env.REPOCARE_LOCAL_DOCKER_IMAGE_GO || 'golang:1.23-alpine';
    case 'rust':
      return process.env.REPOCARE_LOCAL_DOCKER_IMAGE_RUST || 'rust:1.83-slim';
    default:
      return process.env.REPOCARE_LOCAL_DOCKER_IMAGE_NODE || 'node:22-alpine';
  }
}

function runDockerIsolatedCommand(
  worktreeDir: string,
  parsed: ParsedCommand,
  role: 'target' | 'regression',
  signal?: AbortSignal,
): Promise<LocalCommandExecutionStep> {
  return new Promise(resolveStep => {
    const started = Date.now();
    const containerName = `repocare-local-pair-${randomUUID()}`;
    const mountSource = worktreeDir.replace(/\\/g, '/');
    const image = dockerImageForEcosystem(parsed.ecosystem);
    const args = [
      'run',
      '--rm',
      '--init',
      '--name',
      containerName,
      '--network',
      'none',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges:true',
      '--pids-limit',
      '256',
      '--memory',
      '1g',
      '--cpus',
      '2',
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,size=256m',
      '-e',
      'CI=1',
      '-e',
      'NO_COLOR=1',
      '-e',
      'NODE_ENV=test',
      '-e',
      'PYTHONDONTWRITEBYTECODE=1',
      '-v',
      `${mountSource}:/workspace:rw`,
      '-w',
      '/workspace',
      image,
      ...parsed.tokens,
    ];

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      const durationMs = Math.max(1, Date.now() - started);
      const stdoutExcerpt = stdout.slice(0, excerptLimit);
      const stderrExcerpt = stderr.slice(0, excerptLimit);
      const ok = !timedOut && !aborted && exitCode === 0;
      resolveStep({
        role,
        command: parsed.command,
        exitCode,
        ok,
        timedOut,
        aborted,
        durationMs,
        stdoutExcerpt,
        stderrExcerpt,
        failureKind: classifyStepFailure(exitCode, timedOut, aborted, stdoutExcerpt, stderrExcerpt),
      });
    };

    if (signal?.aborted) {
      aborted = true;
      finish(null);
      return;
    }

    let child;
    try {
      child = spawn('docker', args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      stderr = error instanceof Error ? error.message : String(error);
      finish(null);
      return;
    }

    const stopContainer = () => {
      try {
        spawnSync('docker', ['rm', '-f', containerName], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
          timeout: 5_000,
        });
      } catch { /* 容器可能已自行退出 */ }
      try { child.kill('SIGKILL'); } catch { /* 忽略退出竞态 */ }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stopContainer();
    }, 60_000);

    const onAbort = () => {
      aborted = true;
      stopContainer();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < excerptLimit) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < excerptLimit) stderr += chunk.toString('utf8');
    });
    child.on('error', error => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      stderr += (stderr ? '\n' : '') + error.message;
      finish(null);
    });
    child.on('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      finish(code);
    });
  });
}

export async function executeLocalPairedVerification(
  owner: string,
  rootPath: string,
  input: LocalPairedVerificationInput,
  signal?: AbortSignal,
): Promise<LocalPairedVerificationRecord> {
  // 在派生任何 Git 或测试子进程之前，同步校验目标命令与所有回归命令白名单。
  const target = parseCommand(input.targetCommand);
  const parsedRegressions: ParsedCommand[] = [];
  const seenCommands = new Set<string>([target.command]);
  for (const rawCmd of input.regressionCommands ?? []) {
    const parsed = parseCommand(rawCmd);
    if (!seenCommands.has(parsed.command)) {
      seenCommands.add(parsed.command);
      parsedRegressions.push(parsed);
    }
  }
  const explicitPaths = input.paths?.length
    ? [...new Set(input.paths.map(item => safePath(item)))]
    : undefined;

  const isolationMode: LocalVerificationIsolationMode =
    input.isolationMode === 'docker-offline' ? 'docker-offline' : 'host-worktree';

  if (isolationMode === 'docker-offline') {
    const dockerStatus = await probeLocalDockerAvailability();
    if (!dockerStatus.available) {
      throw new Error(
        `已请求本机 Docker 断网容器隔离模式，但当前 Docker 不可用（${dockerStatus.reason || '守护进程未就绪'}）。为遵守安全承诺，系统拒绝静默回退至宿主机执行，请启动 Docker 或显式切换为「宿主机临时工作树」模式。`,
      );
    }
  }

  const repo = openRepository(rootPath);
  const headSha = readHead(repo);
  const branch = readBranch(repo, headSha);
  const repoName = basename(repo.root) || repo.root;
  const allChanges = changedEntries(repo);
  const includedPaths = explicitPaths ?? [...new Set(allChanges.map(item => item.path))];
  const diffFingerprint = makeDiffFingerprint(repo.root, repo, includedPaths);

  const id = randomUUID();
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'repocare-pair-')));
  const baselineDir = join(tempRoot, 'baseline');
  const candidateDir = join(tempRoot, 'candidate');
  const isolatedHome = join(tempRoot, 'isolated-home');
  const createdLinks: string[] = [];

  const baselineSteps: LocalCommandExecutionStep[] = [];
  const candidateSteps: LocalCommandExecutionStep[] = [];
  let candidateStartedAt: string | undefined;

  try {
    mkdirSync(join(isolatedHome, 'appdata'), { recursive: true });
    mkdirSync(join(isolatedHome, 'localappdata'), { recursive: true });
    mkdirSync(join(isolatedHome, 'tmp'), { recursive: true });

    repo.git(['worktree', 'add', '--detach', baselineDir, headSha]);
    repo.git(['worktree', 'add', '--detach', candidateDir, headSha]);

    if (isolationMode === 'host-worktree') {
      createdLinks.push(...linkSharedDependencies(repo.root, baselineDir));
      createdLinks.push(...linkSharedDependencies(repo.root, candidateDir));
    }
    applyCandidateWorkingChanges(repo.root, candidateDir, allChanges, explicitPaths);

    const suite: Array<{ parsed: ParsedCommand; role: 'target' | 'regression' }> = [
      { parsed: target, role: 'target' },
      ...parsedRegressions.map(parsed => ({ parsed, role: 'regression' as const })),
    ];

    const runStep = (dir: string, entry: { parsed: ParsedCommand; role: 'target' | 'regression' }) =>
      isolationMode === 'docker-offline'
        ? runDockerIsolatedCommand(dir, entry.parsed, entry.role, signal)
        : runIsolatedCommand(dir, entry.parsed, entry.role, isolatedHome, signal);

    for (const entry of suite) {
      baselineSteps.push(await runStep(baselineDir, entry));
    }

    candidateStartedAt = new Date().toISOString();
    for (const entry of suite) {
      candidateSteps.push(await runStep(candidateDir, entry));
    }
  } finally {
    // 必须逐个二次确认依赖链接已彻底解绑，否则绝不递归删除工作树或临时根目录，严防穿透删除宿主 node_modules/.venv。
    const failedLinks = createdLinks.filter(link => !removeLinkSafely(link));
    if (failedLinks.length > 0) {
      console.warn(`[RepoCare] 共享依赖链接解绑未完全确认，已中止递归删除以保护宿主目录：${failedLinks.join(', ')}`);
    } else {
      try { repo.git(['worktree', 'remove', '--force', baselineDir], 1); } catch { /* 兜底清理 */ }
      try { repo.git(['worktree', 'remove', '--force', candidateDir], 1); } catch { /* 兜底清理 */ }
      try { repo.git(['worktree', 'prune'], 1); } catch { /* 兜底清理 */ }
      try { rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 兜底清理 */ }
    }
  }

  const finishedAt = new Date().toISOString();
  const durationMs = Math.max(1, Date.now() - startedMs);
  const environmentFingerprint = createHash('sha256')
    .update(`${isolationMode}:${process.platform}:${process.arch}:${process.version}:${headSha}`)
    .digest('hex')
    .slice(0, 16);

  const regressionCommands = parsedRegressions.map(item => item.command);
  const decision = evaluateLocalPair({
    id,
    headSha,
    rootPath: repo.root,
    branch,
    diffFingerprint,
    includedPaths,
    target,
    regressionCommands,
    request: input,
    environmentFingerprint,
    baselineSteps,
    candidateSteps,
    startedAt,
    candidateStartedAt: candidateStartedAt ?? startedAt,
    finishedAt,
  });

  const record: LocalPairedVerificationRecord = {
    id,
    repoName,
    rootPath: repo.root,
    branch,
    headSha,
    diffFingerprint,
    includedPaths,
    mode: decision.mode,
    ecosystem: target.ecosystem,
    framework: target.framework,
    environmentFingerprint,
    executionIsolation: isolationMode,
    verdict: decision.verdict,
    verdictTitle: decision.verdictTitle,
    verdictDetail: decision.verdictDetail,
    regressed: decision.regressed,
    regressedCommands: decision.regressedCommands,
    baselineSteps,
    candidateSteps,
    verificationContext: decision.verificationContext,
    assessment: decision.assessment,
    startedAt,
    finishedAt,
    totalDurationMs: durationMs,
  };

  verificationDb()
    .prepare('INSERT INTO local_verifications (id, owner, root_path, created_at, state) VALUES (?, ?, ?, ?, ?)')
    .run(record.id, owner, repo.root, record.finishedAt, JSON.stringify(record));

  const anyAborted = [...baselineSteps, ...candidateSteps].some(step => step.aborted);
  if (!anyAborted && decision.verdict !== 'blocked') {
    try {
      saveLocalVerificationPreference(owner, repo.root, {
        targetCommand: target.command,
        regressionCommands,
        ...(input.expectedBaselineFailureSignal?.trim()
          ? { expectedBaselineFailureSignal: input.expectedBaselineFailureSignal.trim() }
          : {}),
        isolationMode,
      });
    } catch {
      // 偏好记忆失败不影响本次验证回执返回
    }
  }

  return record;
}

/** 计算当前本机工作树（或指定文件子集）与双版验证器完全一致口径的差异指纹。 */
export function computeWorktreeDiffFingerprint(
  rootPath: string,
  paths?: string[],
): { rootPath: string; headSha: string; includedPaths: string[]; diffFingerprint: string } | null {
  try {
    const repo = openRepository(rootPath);
    const headSha = readHead(repo);
    const includedPaths = paths?.length
      ? [...new Set(paths.map(item => safePath(item)))]
      : [...new Set(changedEntries(repo).map(item => item.path))];
    const diffFingerprint = makeDiffFingerprint(repo.root, repo, includedPaths);
    return { rootPath: repo.root, headSha, includedPaths, diffFingerprint };
  } catch {
    return null;
  }
}

/** 核验持久化双版验证记录是否仍与当前本机工作树 HEAD、覆盖路径及实时差异指纹严格一致。 */
export function verifyRecordMatchesWorktree(
  record: LocalPairedVerificationRecord,
  rootPath: string,
  paths?: string[],
): { matched: boolean; reason?: string; currentFingerprint?: string } {
  let repo: Repository;
  try {
    repo = openRepository(rootPath);
  } catch {
    return { matched: false, reason: '无法打开当前本机 Git 工作树以核验验证指纹。' };
  }
  let recordCanonical = resolve(record.rootPath);
  try { recordCanonical = realpathSync(recordCanonical); } catch { /* 保留原路径比对 */ }
  const sameRoot = process.platform === 'win32'
    ? repo.root.toLowerCase() === recordCanonical.toLowerCase()
    : repo.root === recordCanonical;
  if (!sameRoot) {
    return { matched: false, reason: '验证记录所属工作树与当前仓库不匹配。' };
  }
  let headSha: string;
  try {
    headSha = readHead(repo);
  } catch {
    return { matched: false, reason: '当前仓库缺少有效 HEAD 提交，无法核验验证记录。' };
  }
  if (headSha !== record.headSha) {
    return { matched: false, reason: '本地提交 HEAD 已变化，历史验证回执已过期。' };
  }
  if (paths?.length) {
    const normalized = [...new Set(paths.map(item => safePath(item)))];
    const covered = new Set(record.includedPaths);
    if (!normalized.every(path => covered.has(path))) {
      return { matched: false, reason: '本次提交或交付包含未纳入该次双版验证的新增改动文件。' };
    }
  }
  const currentFingerprint = makeDiffFingerprint(repo.root, repo, record.includedPaths);
  if (currentFingerprint !== record.diffFingerprint) {
    return {
      matched: false,
      reason: '验证后工作树代码已再次修改，差异指纹不匹配，需重新运行双版对照验证。',
      currentFingerprint,
    };
  }
  return { matched: true, currentFingerprint };
}

/** 查询当前工作树是否存在未解决且与当前代码指纹吻合的双版回归硬阻断记录。 */
export function findBlockingRegressionForWorktree(
  owner: string,
  rootPath: string,
  paths?: string[],
): LocalPairedVerificationRecord | null {
  const latest = getLatestLocalVerification(owner, rootPath);
  if (!latest || (!latest.regressed && latest.verdict !== 'regressed')) return null;

  const check = verifyRecordMatchesWorktree(latest, rootPath);
  if (!check.matched) return null;

  if (paths?.length && latest.includedPaths.length > 0) {
    try {
      const normalized = new Set(paths.map(item => safePath(item)));
      const overlaps = latest.includedPaths.some(path => normalized.has(path));
      if (!overlaps) return null;
    } catch {
      return latest;
    }
  }
  return latest;
}

export function getLatestLocalVerification(
  owner: string,
  rootPath?: string,
): LocalPairedVerificationRecord | null {
  if (!owner) return null;
  const database = verificationDb();
  if (rootPath) {
    let canonical = resolve(rootPath);
    try { canonical = realpathSync(canonical); } catch { /* 目录已移除时按规范化路径查询 */ }
    const row = database.prepare(`
      SELECT state FROM local_verifications
      WHERE owner = ? AND root_path IN (?, ?)
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(owner, canonical, resolve(rootPath)) as { state: string } | undefined;
    return row ? (JSON.parse(row.state) as LocalPairedVerificationRecord) : null;
  }
  const row = database.prepare(`
    SELECT state FROM local_verifications
    WHERE owner = ?
    ORDER BY created_at DESC, rowid DESC LIMIT 1
  `).get(owner) as { state: string } | undefined;
  return row ? (JSON.parse(row.state) as LocalPairedVerificationRecord) : null;
}

export function getLocalVerificationById(
  owner: string,
  id: string,
): LocalPairedVerificationRecord | null {
  if (!owner || !id) return null;
  const row = verificationDb().prepare(`
    SELECT state FROM local_verifications WHERE id = ? AND owner = ?
  `).get(id, owner) as { state: string } | undefined;
  return row ? (JSON.parse(row.state) as LocalPairedVerificationRecord) : null;
}

export function listRecentLocalVerifications(
  owner: string,
  rootPath?: string,
  limit = 6,
): LocalPairedVerificationRecord[] {
  if (!owner) return [];
  const clamped = Math.max(1, Math.min(20, Math.trunc(limit) || 6));
  const database = verificationDb();
  if (rootPath) {
    let canonical = resolve(rootPath);
    try { canonical = realpathSync(canonical); } catch { /* 保留解析路径回退 */ }
    const rows = database.prepare(`
      SELECT state FROM local_verifications
      WHERE owner = ? AND root_path IN (?, ?)
      ORDER BY created_at DESC, rowid DESC LIMIT ?
    `).all(owner, canonical, resolve(rootPath), clamped) as Array<{ state: string }>;
    return rows.map(row => JSON.parse(row.state) as LocalPairedVerificationRecord);
  }
  const rows = database.prepare(`
    SELECT state FROM local_verifications
    WHERE owner = ?
    ORDER BY created_at DESC, rowid DESC LIMIT ?
  `).all(owner, clamped) as Array<{ state: string }>;
  return rows.map(row => JSON.parse(row.state) as LocalPairedVerificationRecord);
}

interface LocalPairEvidence {
  id: string;
  headSha: string;
  rootPath: string;
  branch: string;
  diffFingerprint: string;
  includedPaths: string[];
  target: ParsedCommand;
  regressionCommands: string[];
  request: LocalPairedVerificationInput;
  environmentFingerprint: string;
  baselineSteps: LocalCommandExecutionStep[];
  candidateSteps: LocalCommandExecutionStep[];
  startedAt: string;
  candidateStartedAt: string;
  finishedAt: string;
}

type LocalPairDecision = Pick<LocalPairedVerificationRecord,
  'mode' | 'verdict' | 'regressed' | 'regressedCommands' | 'verificationContext' | 'assessment' | 'verdictTitle' | 'verdictDetail'>;

function evaluateLocalPair(input: LocalPairEvidence): LocalPairDecision {
  const { target, regressionCommands, baselineSteps, candidateSteps } = input;
  const commands = [target.command, ...regressionCommands];
  const failureSignal = input.request.expectedBaselineFailureSignal?.trim();
  const mode = failureSignal ? 'bugfix-proof' : 'regression-guard';
  const requirementText = input.request.requirementText?.trim();
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const plan: ReproductionJob['plan'] = {
    mode: 'test', confidence: 'medium', summary: requirementText || '本机工作树双版对照',
    environment: { language: target.ecosystem, dependencies: [] },
    setup: [], steps: commands.map(command => ({ type: 'run-test', command })),
    oracle: { type: 'all-steps-pass', value: '计划内测试全部退出 0' },
    expected: '逐项记录目标与回归测试的真实结果。', evidence: ['stdout', 'stderr', 'test-result'],
    risks: [], missingInformation: [], requiresHumanApproval: true,
  };
  // 防退化模式没有待证明的原版断言，空字符串不能充当匹配所有输出的故障信号。
  const requirements: VerificationContext['requirements'] = failureSignal ? [{
    id: 'local-target', command: target.command, text: requirementText || target.command,
    quote: requirementText || target.command, source: '本机验证请求', failureSignal,
    changedPaths: input.includedPaths,
  }] : [];
  const legacyEcosystem: VerificationEcosystem | undefined =
    target.ecosystem === 'python' || target.ecosystem === 'node' ? target.ecosystem : undefined;
  const legacyFramework: VerificationFramework | undefined =
    target.framework === 'pytest' ||
    target.framework === 'unittest' ||
    target.framework === 'node-test' ||
    target.framework === 'tsx-test' ||
    target.framework === 'vitest'
      ? target.framework
      : undefined;
  const contextFields = {
    ...(legacyEcosystem ? { ecosystem: legacyEcosystem } : {}),
    ...(legacyFramework ? { framework: legacyFramework } : {}),
    baseSha: input.headSha,
    pairId: input.id, patchId: input.diffFingerprint, productionHash: input.diffFingerprint,
    sourceFingerprint: hash([input.headSha, input.diffFingerprint, input.includedPaths]),
    // 基线保持 HEAD，未向两侧注入由候选新增的公共测试。
    sharedTestPaths: [], sharedTestsHash: hash([]),
    planHash: hash(plan), patchedPlanHash: hash(plan), policyRevision: 1,
    sourceUpdatedAt: input.startedAt, requirements, regressionCommands,
    confirmedAt: input.startedAt, confirmedRequirementIds: requirements.map(entry => entry.id),
  };
  const verificationContext: VerificationContext = { ...contextFields, fingerprint: hash(contextFields) };

  function makeJob(role: 'baseline' | 'patched', steps: LocalCommandExecutionStep[], startedAt: string, finishedAt: string): ReproductionJob {
    const blocked = steps.find(step => step.aborted || step.timedOut || step.failureKind === 'aborted' ||
      step.failureKind === 'dependencies' || step.failureKind === 'collection' || step.failureKind === 'sandbox');
    const complete = steps.length === commands.length && steps.every((step, index) =>
      step.command === commands[index] && step.exitCode !== null && !step.aborted);
    let result: NonNullable<ReproductionJob['result']> = 'not-reproduced';
    if (blocked) result = 'blocked';
    else if (!complete) result = 'failed';
    else if (steps.every(step => step.ok && step.exitCode === 0)) result = 'reproduced';
    const normalizeLegacyFailureKind = (kind?: LocalCommandExecutionStep['failureKind']): ReproductionJob['failureKind'] =>
      kind === 'aborted' ? 'sandbox' : kind;
    const evidence: NonNullable<ReproductionJob['verificationSteps']> = steps.map((step, index) => ({
      index: index + 1, type: 'run-test', phase: 'verify', command: step.command,
      code: step.exitCode ?? undefined, ok: step.ok, stdout: step.stdoutExcerpt, stderr: step.stderrExcerpt,
      failureKind: normalizeLegacyFailureKind(step.failureKind),
    }));
    const failureKind = normalizeLegacyFailureKind(blocked?.failureKind ?? steps.find(step => !step.ok)?.failureKind);
    return {
      id: `${input.id}-${role}`, purpose: 'agent-verification', verificationRole: role,
      repoUrl: input.rootPath, branch: input.branch, issueNumber: 0, commitSha: input.headSha,
      sourceUpdatedAt: input.startedAt, verification: verificationContext, plan, status: result, result,
      attempts: steps.length ? 1 : 0, totalAttempts: 1, successfulAttempts: Number(result === 'reproduced'),
      attemptHistory: steps.length ? [{
        index: 1, startedAt, finishedAt, result, failureKind, steps: evidence,
        durationMs: steps.reduce((duration, step) => duration + step.durationMs, 0),
        summary: `共记录 ${steps.length} 条测试命令。`, environmentFingerprint: input.environmentFingerprint,
      }] : [],
      failureKind, artifacts: [], createdAt: startedAt, updatedAt: finishedAt, startedAt, finishedAt,
    };
  }
  const jobs = [
    makeJob('baseline', baselineSteps, input.startedAt, input.candidateStartedAt),
    makeJob('patched', candidateSteps, input.candidateStartedAt, input.finishedAt),
  ];
  let assessment = assessVerification(verificationContext, jobs);
  const coverage = verificationCoverage(verificationContext, jobs);
  const decision = verificationDecision(verificationContext, jobs);

  // 单条命令的真实退出码足以证明退化，即使另一条命令遇到环境或收集故障。
  const guardCommands = mode === 'regression-guard' ? commands : regressionCommands;
  const regressedCommands = guardCommands.filter(command => {
    const baseline = baselineSteps.find(step => step.command === command);
    const candidate = candidateSteps.find(step => step.command === command);
    return baseline?.exitCode === 0 && candidate?.exitCode != null && candidate.exitCode !== 0;
  });
  let verdict: LocalPairDecision['verdict'] = 'inconclusive';
  let verdictTitle = decision.title;
  let verdictDetail = decision.detail;
  if (mode === 'regression-guard') {
    assessment = { ...assessment, reason: '本次只核对所选命令的退化情况，未指定待复现的故障信号。' };
  }
  if (regressedCommands.length) {
    verdict = 'regressed';
    verdictTitle = '候选引入回归';
    verdictDetail = `这些命令在 HEAD 退出 0，在候选版退出非零：${regressedCommands.join('、')}。`;
  } else if (mode === 'regression-guard') {
    if (jobs.every(job => job.result === 'reproduced') &&
        (coverage.state === 'passed' || coverage.state === 'not-planned')) {
      verdict = 'regression-clean';
      verdictTitle = '两版所选命令均通过';
      verdictDetail = `HEAD 和候选工作树各执行 ${commands.length} 条命令，退出码全部为 0。`;
    } else if (jobs.some(job => job.result === 'blocked')) {
      const anyAborted = [...baselineSteps, ...candidateSteps].some(step => step.aborted);
      verdict = 'blocked';
      verdictTitle = anyAborted ? '验证已中止' : '执行环境受阻';
      verdictDetail = anyAborted
        ? '本次双版对照在执行期间被调用方中止，未产生完整通过证据。'
        : '至少一条命令发生超时或遇到运行环境、依赖、测试收集问题，请核对两侧日志。';
    } else {
      verdictTitle = '防退化验证证据不足';
      verdictDetail = '两版未全部通过所选命令，请核对基线失败及缺少退出码的步骤。';
    }
  } else {
    switch (assessment.state) {
      case 'improved': case 'still-failing': case 'not-demonstrated': case 'blocked': case 'inconclusive':
        verdict = assessment.state;
    }
    // 相同的命令也可能执行已被改写的断言、夹具或配置，此时不能把成功归因于修复。
    const explicitFiles = target.tokens.map(token => token.replace(/^\.\//, '').split('::')[0])
      .filter(token => /\.(?:[cm]?[jt]sx?|py|go|rs)$/i.test(token));
    const changedTestInputs = input.includedPaths.filter(path =>
      explicitFiles.includes(path) ||
      /(?:^|\/)(?:conftest\.py|pytest\.ini|setup\.cfg|tox\.ini|pyproject\.toml|package\.json|go\.mod|Cargo\.toml|(?:vitest|vite)\.config\.[^/]+)$/i.test(path) ||
      (!explicitFiles.length && /(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:\.test\.|\.spec\.|(?:^|\/)test_[^/]+\.py$|_test\.py$|_test\.go$)/i.test(path)));
    if (verdict === 'improved' && changedTestInputs.length) {
      verdict = 'inconclusive';
      verdictTitle = '测试输入发生变更';
      verdictDetail = `候选修改了可能影响目标判据的文件：${changedTestInputs.join('、')}。需用相同测试输入再核对修复。`;
      assessment = {
        ...assessment, state: verdict, reason: verdictDetail,
        requirements: assessment.requirements.map(entry => ({ ...entry, outcome: 'inconclusive', reason: verdictDetail })),
      };
    }
  }
  return { mode, verdict, verdictTitle, verdictDetail, regressed: regressedCommands.length > 0,
    regressedCommands, verificationContext, assessment };
}

const unbornHead = '0'.repeat(40);
const excerptLimit = 12_000;
const parseCommand = parseLocalTestCommand;

function readHead(repo: Repository) {
  const head = repo.git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], 1).toString().trim();
  if (!/^[0-9a-f]{40}$/i.test(head) || head === unbornHead) throw new Error('本机 Git 仓库没有有效的 HEAD 提交，无法进行双版验证。');
  return head;
}

function readBranch(repo: Repository, head: string) {
  return repo.git(['symbolic-ref', '--quiet', '--short', 'HEAD'], 1).toString().trim() || (head === unbornHead ? 'main' : 'HEAD');
}

function changedEntries(repo: Repository) {
  const raw = repo.git(['status', '--porcelain=v1', '-z', '-uall', '--find-renames']);
  if (!isUtf8(raw)) throw new Error('Git 工作树文件名不是有效 UTF-8，无法安全同步。');
  const records = raw.toString().split('\0').filter(Boolean);
  const result: Array<{ path: string; previousPath?: string; kind: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' }> = [];
  for (let index = 0; index < records.length; index += 1) {
    const row = records[index];
    const code = row.slice(0, 2);
    const path = safePath(row.slice(3));
    const rename = code.includes('R') || code.includes('C');
    const previousPath = rename ? safePath(records[++index] || '') : undefined;
    const kind = code === '??' ? 'untracked' : rename ? 'renamed' : code.includes('D') ? 'deleted' : code.includes('A') ? 'added' : 'modified';
    result.push({ path, previousPath, kind });
  }
  return result;
}

function discoverTestFiles(rootPath: string) {
  const files: string[] = [];
  const ignored = new Set(['.git', 'node_modules', '.venv', '.pytest_cache', 'dist', 'build', '.next', 'target', 'vendor']);
  const visit = (directory: string, depth: number) => {
    if (depth > 16) return;
    let entries: Dirent[];
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (ignored.has(entry.name) || entry.name.startsWith('.')) continue;
      const absolute = join(directory, entry.name);
      let kind: 'file' | 'directory' | 'other';
      try { kind = entry.isFile() ? 'file' : entry.isDirectory() ? 'directory' : 'other'; } catch { continue; }
      if (kind === 'directory') { visit(absolute, depth + 1); continue; }
      if (kind !== 'file') continue;
      const path = relative(rootPath, absolute).split(sep).join('/');
      const node = /(?:^|\/)(?:tests?|__tests__)\/.*\.(?:[cm]?[jt]sx?)$|(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(path);
      const python = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/i.test(path) || /(?:^|\/)(?:tests?|__tests__)\/.*\.py$/i.test(path);
      const goTest = /(?:^|\/)[^/]+_test\.go$/i.test(path);
      const rustIntegration = /(?:^|\/)tests\/[^/]+\.rs$/i.test(path);
      let rustInline = false;
      if (!rustIntegration && /(?:^|\/)src\/.*\.rs$/i.test(path)) {
        try {
          const stat = lstatSync(absolute, { throwIfNoEntry: false });
          if (stat && stat.isFile() && stat.size <= 64 * 1024) {
            const src = readFileSync(absolute, 'utf8');
            rustInline = /#\[(?:cfg\(test\)|test)\]/.test(src);
          }
        } catch { /* 忽略不可读文件 */ }
      }
      if (node || python || goTest || rustIntegration || rustInline) files.push(path);
    }
  };
  visit(rootPath, 0);
  return files.sort((a, b) => a.localeCompare(b));
}

function polyglotManifestCandidates(rootPath: string): LocalVerificationCandidateCommand[] {
  const result: LocalVerificationCandidateCommand[] = [];
  if (existsSync(join(rootPath, 'go.mod'))) {
    try {
      result.push(candidateFromCommand('go test ./...', 'go-module', ['go.mod']));
    } catch { /* 忽略白名单外情况 */ }
  }
  if (existsSync(join(rootPath, 'Cargo.toml'))) {
    try {
      result.push(candidateFromCommand('cargo test', 'cargo-manifest', ['Cargo.toml']));
    } catch { /* 忽略白名单外情况 */ }
  }
  return result;
}

function candidateFromCommand(command: string, source: LocalVerificationCandidateCommand['source'], relatedPaths?: string[]) {
  const parsed = parseCommand(command);
  return { id: createHash('sha256').update(command).digest('hex').slice(0, 16), label: command, command,
    ecosystem: parsed.ecosystem, framework: parsed.framework, source, ...(relatedPaths?.length ? { relatedPaths } : {}) } satisfies LocalVerificationCandidateCommand;
}

function scriptCandidates(rootPath: string) {
  const packagePath = join(rootPath, 'package.json');
  if (!existsSync(packagePath)) return [] as LocalVerificationCandidateCommand[];
  try {
    const parsed = JSON.parse(readFileSync(packagePath, 'utf8')) as { scripts?: Record<string, unknown> };
    const names = Object.keys(parsed.scripts || {}).filter(name => name === 'test' || /^test:[A-Za-z0-9._-]+$/.test(name));
    return names.map(name => candidateFromCommand(name === 'test' ? 'npm test' : `npm run ${name}`, 'package-scripts', ['package.json']));
  } catch { return []; }
}

function makeDiffFingerprint(rootPath: string, repo: Repository, paths: string[]) {
  try {
    const bundle = buildLocalPatchBundle(rootPath, paths);
    if (bundle.patchSha256) return bundle.patchSha256;
  } catch { /* controlled-write is optional in the local verification path */ }
  const hash = createHash('sha256');
  for (const path of [...paths].sort()) {
    const file = locateFile(rootPath, path);
    hash.update(path + '\0');
    if (file) hash.update(workingText(file));
    else hash.update('<deleted>');
    hash.update('\0');
    try { hash.update(repo.git(['diff', '--no-ext-diff', 'HEAD', '--', path])); } catch { /* retain content fingerprint */ }
  }
  return hash.digest('hex');
}
