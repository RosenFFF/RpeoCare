import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { z } from 'zod';
import type { CliCommandContext, CliCommandModule, CliPairManifest, CliPairReceipt, CliSyncReceiptInput, ParsedCliArgs } from '../../contracts/cli-bridge';
import type { VerificationStepResult } from '../../contracts/workbench';
import { assessVerification, requirementOutcomeLabels, verificationCoverage } from '../../shared/lib/maintenance-verification';
import { assertSafeRelativeRepoPath, cliApiRequest, detectLocalGitMeta, resolveOutputFormat, resolveWebEndpoint } from '../context';
import { formatCliTable } from '../formatters';

const text = z.string().trim().min(1);
const fullSha = /^[a-f\d]{40}$/i;
const cliFrameworks = ['pytest', 'unittest', 'node-test', 'vitest'] as const;
const manifestSchema = z.strictObject({
  repoUrl: text.optional(), branch: text.optional(), baseSha: text.regex(fullSha).optional(),
  framework: z.enum([...cliFrameworks, 'tsx-test']), ecosystem: z.enum(['node', 'python']).optional(),
  title: text, quote: text.optional(), productionPath: text, baselineFile: text, patchedFile: text,
  sharedTestFile: text, sharedTestPath: text.optional(), targetCommand: text, failureSignal: text,
  regressionCommands: z.array(text).optional(), attempts: z.number().int().min(1).max(5).optional(),
}) satisfies z.ZodType<CliPairManifest>;

function splitQuoted(input: string, mode: 'argv' | 'list'): string[] {
  const parts: string[] = [];
  let value = '', quote = '', started = false;
  const flush = () => {
    if (mode === 'argv' ? started : value.trim()) parts.push(mode === 'argv' ? value : value.trim());
    value = ''; started = false;
  };
  for (let index = 0; index < input.length; index++) {
    const char = input[index], next = input[index + 1];
    if (char === '\\' && next && (quote === '"' ? next === '"' || next === '\\' : !quote && /[\s"',;&|<>`]/.test(next))) {
      value += mode === 'list' ? char + next : next;
      started = true; index++;
    } else if (quote && char === quote || !quote && (char === '"' || char === "'")) {
      quote = quote ? '' : char;
      if (mode === 'list') value += char;
      started = true;
    } else if (!quote && mode === 'argv' && (/[;&|<>`]/.test(char) || char === '$' && next === '(')) {
      throw new Error('测试命令不支持未加引号的 shell 运算符；请直接指定程序与参数，多个正常检查用 --regression-cmd 分隔');
    } else if (!quote && (mode === 'list' ? /[,;]/ : /\s/).test(char)) flush();
    else { value += char; started = true; }
  }
  if (quote || input.includes('\0')) throw new Error('测试命令包含未闭合的引号或空字符');
  flush();
  if (mode === 'list' && !parts.length) throw new Error('--regression-cmd 需要至少一条正常检查命令');
  return parts;
}

function toolArguments(name: string, args: string[]) {
  if (name !== 'npx' && !(name === 'npm' && args[0] === 'exec')) return [name, ...args];
  let index = name === 'npx' ? 0 : 1;
  while (['--no-install', '--offline', '--yes', '-y', '--'].includes(args[index])) index++;
  return args.slice(index);
}

function inferFramework(command: string): CliPairManifest['framework'] {
  const [executable, ...args] = splitQuoted(command, 'argv');
  const name = basename((executable || '').replaceAll('\\', '/')).toLowerCase().replace(/\.(exe|cmd)$/, '');
  const moduleIndex = args.indexOf('-m');
  const module = /^(?:python(?:[23](?:\.\d+)?)?|py)$/.test(name) && moduleIndex >= 0 && args.slice(0, moduleIndex).every(arg => arg.startsWith('-'))
    ? args[moduleIndex + 1] : name;
  if (module === 'pytest' || module === 'unittest') return module;
  if (toolArguments(name, args)[0] === 'vitest' || name === 'npm' && args[0] === 'run' && args[1] === 'vitest') return 'vitest';
  return 'node-test';
}

function flag(args: ParsedCliArgs, name: string) {
  const value = args.flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new Error(`--${name} 需要非空参数`);
  return value;
}

function readTextFile(file: string) {
  if (!statSync(file).isFile()) throw new Error(`输入不是普通文件：${file}`);
  return readFileSync(file, 'utf8');
}

function commandManifest(args: ParsedCliArgs, cwd: string): CliPairManifest {
  const inputs = ['target-file', 'baseline', 'patched', 'test-file', 'shared-test-path', 'cmd', 'signal', 'regression-cmd', 'framework'];
  const allowed = new Set([...inputs, 'manifest', 'title', 'attempts', 'out', 'push', 'create-draft', 'include-tests', 'web-url', 'token', 'json', 'format']);
  for (const name of Object.keys(args.flags)) if (!allowed.has(name)) throw new Error(`未知选项 --${name}，请查看 run-pair --help`);
  if (args.positionals.length) throw new Error('run-pair 不接受位置参数，请使用 --manifest 或指定文件选项');
  const file = flag(args, 'manifest'), attempts = flag(args, 'attempts');
  if (file) {
    if (inputs.some(name => args.flags[name] !== undefined)) throw new Error('--manifest 不能与直接指定的测试输入混用');
    const path = resolve(cwd, file);
    const manifest = manifestSchema.parse(JSON.parse(readTextFile(path).replace(/^\uFEFF/, '')));
    return { ...manifest, title: flag(args, 'title') ?? manifest.title, attempts: attempts === undefined ? manifest.attempts : Number(attempts),
      baselineFile: resolve(dirname(path), manifest.baselineFile), patchedFile: resolve(dirname(path), manifest.patchedFile),
      sharedTestFile: resolve(dirname(path), manifest.sharedTestFile) };
  }
  const targetCommand = flag(args, 'cmd'), productionPath = flag(args, 'target-file');
  const framework = flag(args, 'framework'), regression = flag(args, 'regression-cmd');
  return manifestSchema.parse({
    title: flag(args, 'title') ?? `本地双版验证：${productionPath}`, productionPath,
    baselineFile: flag(args, 'baseline'), patchedFile: flag(args, 'patched'), sharedTestFile: flag(args, 'test-file'),
    sharedTestPath: flag(args, 'shared-test-path'), targetCommand, failureSignal: flag(args, 'signal'),
    framework: framework ? z.enum(cliFrameworks).parse(framework) : inferFramework(targetCommand ?? ''),
    regressionCommands: regression ? splitQuoted(regression, 'list') : [], attempts: attempts === undefined ? undefined : Number(attempts),
  });
}

const excluded = new Set(['.git', 'node_modules', '.next', 'dist', 'build', 'target', 'vendor', 'coverage', 'out',
  'data', '_local_archive', '.venv', '__pycache__', '.pytest_cache',
  '.repocare', '.ssh', '.npmrc', '.pypirc', '.git-credentials', '.netrc']);
const skipName = (name: string) => excluded.has(name.toLowerCase()) || /^\.env(?:\.|$)/i.test(name);

function repoPath(input: string) {
  const path = assertSafeRelativeRepoPath(input);
  if (path.split('/').some(skipName)) throw new Error(`隔离目录不能写入此路径：${input}`);
  return path;
}

function snapshotWorkspace(source: string, destination: string, omit: Set<string>) {
  mkdirSync(destination, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const from = join(source, entry.name), to = join(destination, entry.name);
    if (skipName(entry.name) || entry.isSymbolicLink() || omit.has(from)) continue;
    if (entry.isDirectory()) snapshotWorkspace(from, to, omit);
    else if (entry.isFile()) copyFileSync(from, to, constants.COPYFILE_FICLONE);
  }
}

function testEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...source };
  const remove = new Set(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN',
    'GITHUB_CLIENT_SECRET', 'GITEE_CLIENT_SECRET', 'SMTP_PASSWORD', 'NPM_TOKEN', 'NODE_AUTH_TOKEN',
    'CI', 'NO_COLOR', 'FORCE_COLOR', 'NPM_CONFIG_OFFLINE', 'NODE_TEST_CONTEXT']);
  for (const key of Object.keys(env)) {
    if (remove.has(key.toUpperCase()) || /^REPOCARE_/i.test(key)) delete env[key];
  }
  return { ...env, CI: '1', NO_COLOR: '1', npm_config_offline: 'true' };
}

function invocation([executable, ...args]: string[], cwd: string): [string, string[]] {
  const name = executable.toLowerCase().replace(/\.(cmd|exe)$/, '');
  if (name === 'node') return [process.execPath, args];
  if (name === 'unittest' || name === 'pytest' && process.platform === 'win32') {
    return [process.platform === 'win32' ? 'python' : 'python3', ['-m', name, ...args]];
  }
  if (name === 'python3' && process.platform === 'win32') return ['python', args];

  const [tool, ...toolArgs] = toolArguments(name, args);
  if (tool === 'vitest' || tool === 'tsx') {
    const directory = join(cwd, 'node_modules', tool), pkg = join(directory, 'package.json');
    if (existsSync(pkg)) {
      const { bin } = JSON.parse(readTextFile(pkg));
      const entry = typeof bin === 'string' ? bin : bin?.[tool];
      if (typeof entry === 'string') return [process.execPath, [join(directory, assertSafeRelativeRepoPath(entry)), ...toolArgs]];
      throw new Error(`本地 ${tool} 未声明可执行入口`);
    }
    if (name === 'npm' || name === 'npx') throw new Error(`缺少本地依赖 ${tool}，不自动下载`);
  }
  if (process.platform === 'win32' && (name === 'npm' || name === 'npx')) {
    const entry = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', `${name}-cli.js`);
    if (existsSync(entry)) return [process.execPath, [entry, ...args]];
  }
  return [executable, args];
}

function excerpt(output: string, signal: string) {
  const limit = Math.max(4096, signal.length), hit = signal ? output.indexOf(signal) : -1;
  const lastStart = Math.max(0, output.length - limit);
  const start = hit < 0 ? lastStart : Math.max(0, Math.min(lastStart, hit - Math.floor((limit - signal.length) / 2)));
  return output.slice(start, start + limit);
}

function failureFromOutput(output: string, signal: string): NonNullable<VerificationStepResult['failureKind']> {
  if (/ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find (?:module|package) |ModuleNotFoundError:|ImportError:|No module named |ENOTCACHED/i.test(output)) return 'dependencies';
  if (/ERROR collecting |SyntaxError:|no tests (?:ran|found)|no test files found|could not find ['"]|unrecognized arguments:/i.test(output)) return 'collection';
  return (signal && output.includes(signal)) || /AssertionError|ERR_ASSERTION|AssertionFailedError/.test(output) ? 'assertion' : 'unknown';
}

function executeStep(plan: { command: string; argv: string[] }, cwd: string, env: NodeJS.ProcessEnv, signal: string): VerificationStepResult {
  const step = { type: 'run-test', phase: 'verify', command: plan.command } as const;
  let file: string, args: string[];
  try { [file, args] = invocation(plan.argv, cwd); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ...step, code: 126, ok: false, stdout: '', stderr: excerpt(`未启动测试，无法解析执行入口：${message}`, ''), failureKind: 'dependencies' };
  }
  const run = spawnSync(file, args, { cwd, env, encoding: 'utf8', shell: false, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
  const stdout = run.stdout ?? '', stderr = run.stderr ?? '', error = run.error as NodeJS.ErrnoException | undefined;
  const code = error?.code === 'ETIMEDOUT' ? 124 : error?.code === 'ENOENT' ? 127 : error || run.signal ? 126 : run.status ?? 126;
  const diagnostic = error?.message ?? (run.signal ? `进程由 ${run.signal} 终止` : '');
  const failureKind = error?.code === 'ETIMEDOUT' ? 'timeout' : error?.code === 'ENOENT' ? 'dependencies'
    : error || run.signal ? 'unknown' : failureFromOutput(`${stdout}\n${stderr}`, signal);
  return { ...step, code, ok: code === 0,
    stdout: excerpt(stdout, signal), stderr: excerpt(diagnostic ? `${stderr}\n${diagnostic}` : stderr, signal),
    ...(code === 0 ? {} : { failureKind }) };
}

export function executeLocalPairRun(manifest: CliPairManifest, ctx: CliCommandContext): CliPairReceipt {
  const spec = manifestSchema.parse(manifest), attempts = spec.attempts ?? 3;
  const ecosystem = spec.framework === 'pytest' || spec.framework === 'unittest' ? 'python' : 'node';
  if (spec.ecosystem && spec.ecosystem !== ecosystem) throw new Error('ecosystem 与测试框架不匹配');
  const productionPath = repoPath(spec.productionPath);
  const testPath = repoPath(spec.sharedTestPath ?? `tests/${basename(spec.sharedTestFile)}`);
  const [productionKey, testKey] = [productionPath.toLowerCase(), testPath.toLowerCase()];
  if (productionKey === testKey || productionKey.startsWith(`${testKey}/`) || testKey.startsWith(`${productionKey}/`)) {
    throw new Error('生产文件与共享测试不能使用相同或相互嵌套的路径');
  }
  const regressionCommands = spec.regressionCommands ?? [];
  const commands = [spec.targetCommand, ...regressionCommands].map(command => ({ command, argv: splitQuoted(command, 'argv') }));
  if (commands.some(({ argv }) => !argv[0])) throw new Error('测试命令缺少可执行入口');
  if (new Set(commands.map(({ argv }) => JSON.stringify(argv))).size !== commands.length) throw new Error('正常检查不能重复目标命令或其他正常检查');

  const cwd = realpathSync(ctx.cwd), git = detectLocalGitMeta(cwd);
  const inputs = [spec.baselineFile, spec.patchedFile, spec.sharedTestFile].map(file => resolve(cwd, file));
  const [beforeContent, afterContent, sharedTestCode] = inputs.map(readTextFile);
  const baseSha = spec.baseSha ?? (git.commitSha && fullSha.test(git.commitSha) ? git.commitSha : createHash('sha1').update(beforeContent).update(sharedTestCode).digest('hex'));
  const repoUrl = spec.repoUrl ?? (git.repoUrl || `local:${basename(cwd)}`), branch = spec.branch ?? (git.branch || 'local');
  const sha256 = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
  const environmentFingerprint = sha256([process.platform, process.arch, process.version, spec.framework]).slice(0, 16);
  const requirements = [{ id: 'R1', text: spec.title, quote: spec.quote ?? spec.title, source: '本地 CLI 输入',
    command: spec.targetCommand, failureSignal: spec.failureSignal, changedPaths: [productionPath] }];
  const fingerprint = sha256([baseSha, repoUrl, branch, spec.framework, attempts, requirements, regressionCommands, testPath, beforeContent, afterContent, sharedTestCode]);
  const pairId = randomUUID(), confirmedAt = new Date().toISOString();
  const context = { baseSha, pairId, fingerprint, requirements, sharedTestPaths: [testPath], regressionCommands };
  const patchDiff = createTwoFilesPatch(`a/${productionPath}`, `b/${productionPath}`, beforeContent, afterContent);
  const diffBody = patchDiff.split('\n@@ ').slice(1).join('\n');
  const metrics = { attemptsPerVersion: attempts, baselineDurationMs: 0, patchedDurationMs: 0,
    changedFiles: Number(beforeContent !== afterContent), diffLines: diffBody.split('\n').filter(line => /^[+-]/.test(line)).length };

  const jobs: CliPairReceipt['jobs'] = [], env = testEnvironment(ctx.env);
  const modules = join(cwd, 'node_modules'), linkModules = ecosystem === 'node' && statSync(modules, { throwIfNoEntry: false })?.isDirectory();
  const root = mkdtempSync(join(tmpdir(), 'repocare-cli-pair-'));
  try {
    const snapshot = join(root, 'snapshot');
    const omit = new Set([...inputs, realpathSync(root), join(cwd, productionPath), join(cwd, testPath)]);
    if (ctx.env.REPOCARE_CONFIG_PATH) omit.add(resolve(cwd, ctx.env.REPOCARE_CONFIG_PATH));
    snapshotWorkspace(cwd, snapshot, omit);
    for (const role of ['baseline', 'patched'] as const) {
      const directory = join(root, role), history = [], content = role === 'baseline' ? beforeContent : afterContent;
      let duration = 0;
      for (let index = 1; index <= attempts; index++) {
        cpSync(snapshot, directory, { recursive: true, mode: constants.COPYFILE_FICLONE });
        for (const [path, body] of [[productionPath, content], [testPath, sharedTestCode]]) {
          const destination = join(directory, path);
          mkdirSync(dirname(destination), { recursive: true });
          writeFileSync(destination, body, 'utf8');
        }
        if (linkModules) symlinkSync(modules, join(directory, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
        const start = performance.now();
        const steps = commands.map((command, position) => executeStep(command, directory, env, position === 0 ? spec.failureSignal : ''));
        duration += performance.now() - start;
        history.push({ index, environmentFingerprint, steps });
        rmSync(directory, { recursive: true, force: true });
      }
      metrics[role === 'baseline' ? 'baselineDurationMs' : 'patchedDurationMs'] = Math.round(duration);
      jobs.push({ verificationRole: role, commitSha: baseSha, totalAttempts: attempts, attemptHistory: history,
        verification: { pairId, fingerprint, confirmedAt, confirmedRequirementIds: requirements.map(requirement => requirement.id) },
        status: history.every(attempt => attempt.steps.every(step => step.ok)) ? 'reproduced' : 'not-reproduced' });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }

  const result = assessVerification(context, jobs), coverage = verificationCoverage(context, jobs);
  const regressed = coverage.results.some(check => check.regressed);
  const passed = !regressed && result.state === 'improved' && coverage.state === 'passed' && jobs.every(job => job.status === (job.verificationRole === 'baseline' ? 'not-reproduced' : 'reproduced'));
  return { schemaVersion: 1, id: pairId, generatedAt: new Date().toISOString(), provenance: 'cli-local-runner', repoUrl, branch,
    title: spec.title, ecosystem, framework: spec.framework, productionPath, beforeContent, afterContent, patchDiff, sharedTestCode,
    recordedState: result.state, regressed, expectedDecisionTone: regressed || result.state === 'still-failing' ? 'danger' : passed ? 'success' : 'unknown',
    metrics, context, jobs };
}

export const runPairCommand: CliCommandModule = {
  name: 'run-pair', summary: '在独立的本地工作副本中运行双版同测试，记录每轮证据；发现正常行为回归时退出 1。',
  usage: [
    'repocare run-pair --manifest <pair.json> [--attempts <1..5>] [--out <receipt.json>] [--json | --format <table|json>]',
    'repocare run-pair --target-file <仓库路径> --baseline <原文件> --patched <候选文件> --test-file <共享测试> --cmd <目标命令> --signal <故障信号>',
    '  [--shared-test-path <仓库路径>] [--regression-cmd <正常检查，可用逗号或分号分隔>] [--framework <pytest|unittest|node-test|vitest>] [--title <标题>]',
    '  [--push | --create-draft] [--include-tests] [--web-url <地址>] [--token <令牌>]',
    '只运行已审阅的清单和代码。临时目录不是安全沙箱；严格门禁请用 repocare verify <receipt.json> --strict-pass。',
  ],
  async run(args, ctx) {
    const format = resolveOutputFormat(args.flags);
    if (format !== 'json' && format !== 'table') throw new Error('run-pair 的 --format 仅支持 table 或 json');
    const output = flag(args, 'out'), destination = output && resolve(ctx.cwd, output);
    const receipt = executeLocalPairRun(commandManifest(args, ctx.cwd), ctx);
    const json = JSON.stringify(receipt, null, 2);
    if (destination) {
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, `${json}\n`, { encoding: 'utf8', mode: 0o600 });
    }
    if (format === 'json') ctx.stdout(json);
    else {
      const coverage = verificationCoverage(receipt.context, receipt.jobs);
      const rows = receipt.jobs.map((job): string[] => {
        const baseline = job.verificationRole === 'baseline';
        const passed = job.attemptHistory.filter(attempt => attempt.steps?.[0]?.ok).length;
        return [baseline ? '基线' : '候选', job.status, `${passed}/${job.totalAttempts}`,
          String(baseline ? receipt.metrics.baselineDurationMs : receipt.metrics.patchedDurationMs)];
      });
      ctx.stdout(formatCliTable(['版本', '执行状态', '目标通过轮次', '耗时 (ms)'], rows));
      ctx.stdout(`目标：${requirementOutcomeLabels[receipt.recordedState]}；${coverage.label}；严格门禁：${receipt.expectedDecisionTone === 'success' ? '通过' : '未通过'}`);
      ctx.stdout(destination ? `回执：${destination}` : '回执未写盘，可用 --out 指定路径。');
    }
    if (args.flags.push || args.flags['create-draft']) {
      try {
        const { webUrl, token } = resolveWebEndpoint(args.flags, ctx.env);
        const body: CliSyncReceiptInput = { action: 'sync-receipt', receipt, createDraft: Boolean(args.flags['create-draft']), includeSharedTests: Boolean(args.flags['include-tests']) };
        await cliApiRequest('/api/cli', { method: 'POST', webUrl, token, requireToken: true, body }, ctx);
        if (format === 'table') ctx.stdout('回执已同步至 Web 工作台。');
      } catch (error) {
        ctx.stderr(`本地回执已生成，Web 同步失败：${error instanceof Error ? error.message : '未知错误'}`);
        return 1;
      }
    }
    return receipt.regressed ? 1 : 0;
  },
};
