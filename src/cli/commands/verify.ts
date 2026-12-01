import { existsSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { z } from 'zod';
import type { MiniBenchmarkIndex } from '../../contracts/benchmark';
import type { CliCommandModule, CliPairReceipt, CliSyncReceiptInput, ParsedCliArgs } from '../../contracts/cli-bridge';
import { assessVerification, verificationCoverage } from '../../shared/lib/maintenance-verification';
import { cliApiRequest, resolveOutputFormat, resolveWebEndpoint } from '../context';
import { formatVerifyOutput, writeSummaryFileIfRequested } from '../formatters';

const text = z.string().trim().min(1);
const stateSchema = z.enum(['unconfirmed', 'pending', 'blocked', 'improved', 'still-failing', 'not-demonstrated', 'inconclusive', 'stale']);
const ecosystemSchema = z.enum(['python', 'node']);
const contextSchema = z.object({
  baseSha: text, pairId: text, fingerprint: text,
  sharedTestPaths: z.array(text), regressionCommands: z.array(text),
  requirements: z.array(z.object({ id: text, text, quote: text, command: text, failureSignal: text, changedPaths: z.array(text), source: text })).nonempty(),
  acceptanceSource: z.object({
    kind: z.literal('maintainer-supplied'), declaration: z.enum(['withheld', 'reviewed-candidate']),
    note: z.string(), recordedAt: text, testPath: text, contentHash: text, parentFingerprint: text,
  }).optional(),
});
const stepSchema = z.object({
  type: z.enum(['goto', 'click', 'fill', 'expect', 'run-test', 'run-command', 'create-file', 'request']),
  phase: z.enum(['verify', 'setup', 'dependencies']).optional(), command: text.optional(), ok: z.boolean(),
  index: z.number().int().nonnegative().optional(), target: z.string().optional(), path: z.string().optional(), background: z.boolean().optional(),
  code: z.number().int().optional(), stdout: z.string().optional(), stderr: z.string().optional(),
  failureKind: z.enum(['source', 'sandbox', 'dependencies', 'collection', 'assertion', 'setup', 'timeout', 'unknown']).optional(),
});
const jobSchema = z.object({
  verificationRole: z.enum(['baseline', 'patched']), commitSha: text,
  status: z.enum(['draft', 'awaiting-confirmation', 'queued', 'running', 'reproduced', 'not-reproduced', 'blocked', 'unsafe', 'failed', 'cancelled']),
  totalAttempts: z.number().int().positive(),
  verification: z.object({ pairId: text, fingerprint: text, confirmedAt: text.optional(), confirmedRequirementIds: z.array(text).optional() }),
  attemptHistory: z.array(z.object({ index: z.number().int().positive(), environmentFingerprint: text, steps: z.array(stepSchema).optional() })),
});
const receiptSchema = z.object({
  id: text.optional(), context: contextSchema.optional(), verification: contextSchema.optional(), jobs: z.array(jobSchema).length(2),
  recordedState: stateSchema.optional(), assessment: z.object({ state: stateSchema }).optional(),
  regressed: z.boolean().optional(), expectedDecisionTone: text.optional(),
  metrics: z.object({ attemptsPerVersion: z.number().int().positive().optional() }).optional(),
});
const indexSchema = z.object({
  schemaVersion: z.literal(1), totals: z.record(z.string(), z.number().int()),
  cases: z.array(receiptSchema.extend({ ecosystem: ecosystemSchema })).nonempty(),
});
const pairReceiptSchema = receiptSchema.extend({
  schemaVersion: z.literal(1), provenance: z.literal('cli-local-runner'), id: text, generatedAt: text,
  repoUrl: z.string(), branch: z.string(), title: text, ecosystem: ecosystemSchema,
  framework: z.enum(['pytest', 'unittest', 'node-test', 'tsx-test', 'vitest']),
  productionPath: text, beforeContent: z.string(), afterContent: z.string(), patchDiff: z.string(), sharedTestCode: z.string(),
  context: contextSchema, recordedState: stateSchema, regressed: z.boolean(),
  expectedDecisionTone: z.enum(['success', 'danger', 'warning', 'unknown']),
  metrics: z.object({
    attemptsPerVersion: z.number().int().positive(), baselineDurationMs: z.number().nonnegative(), patchedDurationMs: z.number().nonnegative(),
    changedFiles: z.number().int().nonnegative(), diffLines: z.number().int().nonnegative(),
  }),
}) satisfies z.ZodType<CliPairReceipt>;

function reviewReceipt(row: z.infer<typeof receiptSchema>, fallback: string, indexed: boolean) {
  const context = row.context ?? row.verification;
  if (!context) throw new Error('回执缺少验证上下文');
  const { jobs } = row;
  const errors = new Set<string>();
  if (new Set(jobs.map(job => job.verificationRole)).size !== 2) errors.add('双版角色不完整');
  if (jobs[0].totalAttempts !== jobs[1].totalAttempts) errors.add('双版尝试次数不同');
  const attemptsPerVersion = row.metrics?.attemptsPerVersion;
  if (attemptsPerVersion !== undefined && jobs.some(job => job.totalAttempts !== attemptsPerVersion)) errors.add('回执记录的每版尝试次数与执行记录不一致');
  if (new Set(jobs.flatMap(job => job.attemptHistory.map(attempt => attempt.environmentFingerprint))).size !== 1) errors.add('环境指纹不一致');
  const targets = new Set(context.requirements.map(requirement => requirement.command));
  if (context.regressionCommands.some(command => targets.has(command))) errors.add('正常检查不能重复目标命令');
  const planned = new Set([...targets, ...context.regressionCommands]);
  for (const job of jobs) {
    if (job.commitSha !== context.baseSha || job.verification.pairId !== context.pairId || job.verification.fingerprint !== context.fingerprint) {
      errors.add('版本或计划指纹不一致');
    }
    const indices = new Set(job.attemptHistory.map(attempt => attempt.index));
    if (indices.size !== job.totalAttempts || job.attemptHistory.length !== job.totalAttempts || [...indices].some(index => index > job.totalAttempts)) {
      errors.add('尝试编号不完整');
    }
    const finished = job.status === 'reproduced' || job.status === 'not-reproduced';
    for (const attempt of job.attemptHistory) {
      const seen = new Set<string>();
      for (const step of attempt.steps ?? []) {
        if (step.phase !== 'verify') continue;
        if (job.status === 'reproduced' && (!step.ok || (step.code !== undefined && step.code !== 0))) errors.add('成功状态与失败步骤矛盾');
        if (step.code !== undefined && step.ok !== (step.code === 0)) errors.add('命令记录缺失、重复或退出码矛盾');
        if (!finished || !step.command || !planned.has(step.command)) continue;
        if (seen.has(step.command) || step.code === undefined) errors.add('命令记录缺失、重复或退出码矛盾');
        seen.add(step.command);
      }
      if (finished && seen.size !== planned.size) errors.add('命令记录缺失、重复或退出码矛盾');
    }
  }

  const stale = row.assessment?.state === 'stale';
  const { state } = assessVerification(context, jobs, stale);
  const coverage = verificationCoverage(context, jobs, stale);
  const regressed = coverage.results.some(check => check.regressed);
  const passed = !regressed && state === 'improved' && coverage.state === 'passed'
    && jobs.every(job => job.status === (job.verificationRole === 'baseline' ? 'not-reproduced' : 'reproduced'));
  const tone = regressed || state === 'still-failing' ? 'danger' : passed ? 'success' : 'unknown';
  if (indexed && (!row.id || !row.recordedState || row.regressed === undefined || !row.expectedDecisionTone)) errors.add('索引条目缺少标识或判定记录');
  if ([row.recordedState, row.assessment?.state].some(recorded => recorded !== undefined && recorded !== state)) errors.add('判定与记录状态不一致');
  if ((row.regressed !== undefined && row.regressed !== regressed) || (row.expectedDecisionTone !== undefined && row.expectedDecisionTone !== tone)) {
    errors.add('回归判定与记录不一致');
  }
  return { id: row.id ?? fallback, state, coverage: coverage.state, regressed, valid: errors.size === 0, passed, errors: [...errors] };
}

export function verifyReceiptData(input: unknown, fallback = '回执', indexed = false) {
  return reviewReceipt(receiptSchema.parse(input), fallback, indexed);
}

function defaultReceiptPath(cwd = process.cwd()): { path: string; usedBuiltinFallback: boolean } {
  const localPath = resolve(cwd, 'public/evidence/benchmark-index.json');
  if (existsSync(localPath)) return { path: localPath, usedBuiltinFallback: false };
  return {
    path: resolve(__dirname, '../../../public/evidence/benchmark-index.json'),
    usedBuiltinFallback: true,
  };
}

export function verifyReceiptFile(file?: string, singleReceiptOnly = false, cwd = process.cwd()) {
  const resolvedFile = file ?? defaultReceiptPath(cwd).path;
  const input: unknown = JSON.parse(readFileSync(resolvedFile, 'utf8'));
  const fallback = basename(resolvedFile);
  const indexed = input !== null && typeof input === 'object' && 'cases' in input;
  if (!indexed) return { input, indexed, cases: [verifyReceiptData(input, fallback)] };
  if (singleReceiptOnly) throw new Error('--push 仅用于单份 run-pair 回执，不能推送基准索引');

  const index = indexSchema.parse(input);
  const cases = index.cases.map(row => reviewReceipt(row, fallback, true));
  const observed = {
    cases: cases.length,
    pythonCases: index.cases.filter(row => row.ecosystem === 'python').length,
    nodeCases: index.cases.filter(row => row.ecosystem === 'node').length,
    verifiedPass: cases.filter(row => row.passed).length,
    regressionsCaught: cases.filter(row => row.regressed).length,
    stillFailing: cases.filter(row => row.state === 'still-failing').length,
    blocked: cases.filter(row => row.state === 'blocked').length,
    totalPairedAttempts: index.cases.reduce((total, row) => total + row.jobs.reduce((count, job) => count + job.attemptHistory.length, 0), 0),
  } satisfies MiniBenchmarkIndex['totals'];
  if (Object.keys(index.totals).length !== Object.keys(observed).length || Object.entries(observed).some(([key, value]) => index.totals[key] !== value)) {
    throw new Error('索引汇总与实际回执不一致');
  }
  if (new Set(cases.map(row => row.id)).size !== cases.length) throw new Error('索引条目标识重复');
  return { input, indexed, cases };
}

const switches = new Set(['json', 'strict-pass', 'push', 'create-draft', 'include-tests']);
const options = new Set(['format', 'summary-file', 'web-url', 'token']);

function validateArgs({ flags, positionals }: ParsedCliArgs) {
  for (const [name, value] of Object.entries(flags)) {
    if (switches.has(name)) {
      if (typeof value !== 'boolean') throw new Error(`选项 --${name} 不接受参数值`);
    } else if (options.has(name)) {
      if (typeof value !== 'string' || !value.trim()) throw new Error(`选项 --${name} 需要参数值`);
    } else throw new Error(`未知选项，请查看 --help：--${name}`);
  }
  if (positionals.length > 1) throw new Error('只接受一个路径参数');
}

function isPairReceipt(input: unknown): input is CliPairReceipt {
  return pairReceiptSchema.safeParse(input).success;
}

const syncResultSchema = z.object({
  event: z.object({ id: text, draftIds: z.array(text).optional() }),
  drafts: z.array(z.object({ id: text })).optional(),
  draftIds: z.array(text).optional(),
});

export const verifyCommand: CliCommandModule = {
  name: 'verify',
  summary: '离线复核双版回执或基准索引，不执行回执命令，也不验证签名。',
  usage: [
    'repocare verify [回执或索引.json] [--strict-pass] [--json | --format <table|json|markdown|sarif|github>] [--summary-file <path>]',
    'repocare verify receipt.json --push [--create-draft] [--include-tests] [--web-url <url>] [--token <token>]',
  ],
  async run(args, ctx) {
    let json = Boolean(args.flags.json) || args.flags.format === 'json';
    try {
      validateArgs(args);
      const format = resolveOutputFormat(args.flags);
      json = format === 'json';
      const path = args.positionals[0];
      const push = Boolean(args.flags.push || args.flags['create-draft']);
      const fallbackInfo = path === undefined ? defaultReceiptPath(ctx.cwd) : undefined;
      if (fallbackInfo?.usedBuiltinFallback && !push) {
        ctx.stderr('提示：当前目录未发现 public/evidence/benchmark-index.json，本次复核的是 RepoCare 内置 12 仓演示基准（不代表当前仓库补丁已验证通过）；复核本地回执请运行 repocare verify <receipt.json> --strict-pass。');
      }
      const { input, cases } = verifyReceiptFile(path === undefined ? fallbackInfo?.path : resolve(ctx.cwd, path), push, ctx.cwd);
      const strict = Boolean(args.flags['strict-pass']);
      const ok = cases.every(row => row.valid && (!strict || row.passed));
      const report = { ok, strict, cases };
      const summaryFileFlag = args.flags['summary-file'];
      if (summaryFileFlag || ctx.env.GITHUB_STEP_SUMMARY) {
        await writeSummaryFileIfRequested(
          formatVerifyOutput(report, 'markdown'),
          typeof summaryFileFlag === 'string' ? resolve(ctx.cwd, summaryFileFlag) : summaryFileFlag,
          ctx.env,
        );
      }
      if (push) {
        if (!cases[0].valid) throw new Error(`回执未通过本地复核，拒绝推送：${cases[0].errors.join('；')}`);
        if (!isPairReceipt(input)) throw new Error('--push 仅用于单份 run-pair 回执，需包含 productionPath、beforeContent、afterContent、context、jobs 等完整字段');
        const { webUrl, token } = resolveWebEndpoint(args.flags, ctx.env);
        const body = { action: 'sync-receipt', receipt: input, createDraft: Boolean(args.flags['create-draft']), includeSharedTests: Boolean(args.flags['include-tests']) } satisfies CliSyncReceiptInput;
        const result = syncResultSchema.safeParse(await cliApiRequest('/api/cli', { method: 'POST', webUrl, token, requireToken: true, body }, ctx));
        if (!result.success) throw new Error('工作台返回的同步事件或草稿 ID 无效，无法确认同步结果');
        if (!json) {
          const { event, drafts } = result.data;
          const draftIds = drafts?.map(draft => draft.id) ?? event.draftIds ?? result.data.draftIds ?? [];
          ctx.stderr(`回执同步成功，事件 ID：${event.id}${draftIds.length ? `；草稿 ID：${draftIds.join('、')}` : ''}；工作台：${webUrl}/improvements`);
        }
      }
      ctx.stdout(formatVerifyOutput(report, format));
      return ok ? 0 : 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : '无法读取输入';
      if (json) ctx.stdout(JSON.stringify({ ok: false, error: message }));
      else ctx.stderr(`复核失败：${message}`);
      return 1;
    }
  },
};
