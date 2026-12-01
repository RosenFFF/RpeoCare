import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { z } from 'zod';
import type { BenchmarkCaseRecord, MiniBenchmarkIndex } from '../src/contracts/benchmark';
import type { VerificationStepResult } from '../src/contracts/workbench';
import { assessVerification, verificationCoverage, type EvidenceJob } from '../src/shared/lib/maintenance-verification';
import { maintenanceTestPlan } from '../src/server/workbench/maintenance-verification';
import catalog from '../evaluation/mini-benchmark/catalog.json';
import governanceCohort from '../evaluation/mini-benchmark/governance.json';
import archived from '../public/evidence/dotenv-revised.json';

const spec = z.object({ id: z.string().regex(/^[a-z0-9-]+$/), repository: z.string(), issueUrl: z.string(), ref: z.string(), baseSha: z.string().regex(/^[a-f0-9]{40}$/), framework: z.enum(['pytest','unittest','node-test','tsx-test']), title: z.string(), failureSignal: z.string(), regressionSignal: z.string().optional(), expectedState: z.enum(['improved','inconclusive','still-failing']) });
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const root = resolve(__dirname, '..');
const tsx = join(root, 'node_modules/tsx/dist/cli.mjs');
const env: NodeJS.ProcessEnv = { ...process.env, PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: '', PYTEST_ADDOPTS: '', NODE_OPTIONS: '', NO_COLOR: '1', TSX_DISABLE_CACHE: '1' };
delete env.FORCE_COLOR;
const python = ['python3','python'].find(bin => spawnSync(bin, ['-c','import pytest'], { env, windowsHide: true, timeout: 10000 }).status === 0);
if (!python) throw new Error('Offline benchmark requires a local Python installation with pytest.');
const runtime = { os: process.platform, arch: process.arch, release: release(), node: process.version,
  python: execFileSync(python, ['-c','import sys, pytest; print(sys.version, pytest.__version__)'], { env, encoding: 'utf8' }).trim(),
  tsx: JSON.parse(readFileSync(join(root,'node_modules/tsx/package.json'),'utf8')).version };
const generatedAt = new Date().toISOString();

function execute(command: string, cwd: string, expectedSignal?: string): VerificationStepResult {
  const parts = command.split(' ');
  const [bin, args] = parts[0] === 'python3' ? [python!, parts.slice(1)] as const :
    [process.execPath, parts[0] === 'npx' ? [tsx, ...parts.slice(2)] : parts.slice(1)] as const;
  const run = spawnSync(bin, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 128000 });
  if (run.error) throw run.error;
  const clean = (value: string) => value.replaceAll(JSON.stringify(cwd).slice(1, -1), '<fixture>').replaceAll(pathToFileURL(cwd).href, '<fixture>').replaceAll(cwd, '<fixture>').replaceAll(cwd.replaceAll('\\', '/'), '<fixture>').trim();
  const output = clean(run.stdout + '\n' + run.stderr);
  const assertion = run.status === 1 && /AssertionError|ERR_ASSERTION/.test(output) && !!expectedSignal && output.includes(expectedSignal);
  const selected = command.match(/--test-name-pattern=(target|normal)/)?.[1];
  const passed = selected ? output.split('\n').some(line => line.trim() === 'ok 1 - ' + selected) : /(?:1 passed|Ran 1 test)/.test(output);
  if (expectedSignal ? !assertion : run.status !== 0 || !passed) throw new Error(command + ': unexpected test outcome\n' + output);
  return { type: 'run-test', phase: 'verify', command, code: run.status!, ok: run.status === 0,
    ...(assertion ? { failureKind: 'assertion' as const } : {}), stdout: clean(run.stdout), stderr: clean(run.stderr) };
}

function replay(entry: z.infer<typeof spec>): BenchmarkCaseRecord {
  const {id, framework, baseSha} = entry;
  const ecosystem = ['pytest','unittest'].includes(framework) ? 'python' : 'node';
  const ext = ecosystem === 'python' ? 'py' : framework === 'tsx-test' ? 'ts' : 'mjs';
  const isArchive = id === 'dotenv-256';
  const source = isArchive ? 'dotenv.py' : 'subject.' + ext;
  const test = isArchive ? 'test_repocare_independent.py' : ecosystem === 'python' ? 'test_shared.py' : 'shared.test.' + ext;
  const read = (name: string) => readFileSync(join(root,'evaluation/mini-benchmark/cases',id,name),'utf8');
  const baseline = read(source), patched = read('patched.' + ext), sharedTestCode = read(test);
  const file = isArchive ? 'src/dotenv/main.py' : id === 'cattrs-800' ? 'src/cattrs/disambiguators.py' : source;
  const patchDiff = isArchive ? read('override.patch') : createTwoFilesPatch('a/' + file, 'b/' + file, baseline, patched);
  const common = { id, framework, repository: entry.repository, repoUrl: 'https://github.com/' + entry.repository, issueUrl: entry.issueUrl,
    issueTitle: entry.title, ref: entry.ref, ecosystem, sharedTestCode, patchDiff } as const;
  const metrics = { attemptsPerVersion: 3, baselineDurationMs: 0, patchedDurationMs: 0, changedFiles: 1,
    diffLines: patchDiff.split('\n').filter(line => /^[+-](?![+-]{2})/.test(line)).length };
  let record: BenchmarkCaseRecord;
  if (isArchive) {
    record = { ...common, metrics, context: archived.context, jobs: archived.jobs as EvidenceJob[], provenance: 'archived-docker-run',
      sourceIndex: '/evidence/dotenv-revised.json', sourceSha256: archived.sourceSha256, date: archived.date,
      summaryZh: '历史容器回执；源码与测试为等价最小示例，不是归档原文。历史耗时未记录（0 表示未提供）。',
      recordedState: 'improved', expectedDecisionTone: 'success', regressed: false };
  } else {
    const command = (name: string) => framework === 'pytest' ? 'python3 -m pytest ' + test + '::test_' + name + ' -q' :
      framework === 'unittest' ? 'python3 -m unittest test_shared.FormatTests.test_' + name :
      (framework === 'tsx-test' ? 'npx tsx' : 'node') + ' --test --test-reporter=tap --test-name-pattern=' + name + ' ' + test;
    const target = command('target'), normal = command('normal');
    const requirement = { text: entry.title, quote: entry.title, command: target, failureSignal: entry.failureSignal, changedPaths: [file] };
    const plan = maintenanceTestPlan({requirements: [requirement], regressionCommands: [normal]});
    const sourceSha256 = sha(JSON.stringify([baseline, patched, sharedTestCode]));
    const fingerprint = sha(JSON.stringify([id, baseSha, sourceSha256, plan, test]));
    const environmentFingerprint = sha(JSON.stringify({ runtime, framework, pytestPluginAutoload: false }));
    const pairId = id + '-' + fingerprint.slice(0, 12);
    const context = {baseSha, fingerprint, pairId, requirements: [{ ...requirement, id: 'R1', source: 'RepoCare 本地最小场景' }], sharedTestPaths: [test], regressionCommands: [normal]};
    const jobs: EvidenceJob[] = [];
    for (const role of ['baseline', 'patched'] as const) {
      const history: EvidenceJob['attemptHistory'] = [];
      let duration = 0;
      for (let index = 1; index <= 3; index++) {
        const dir = mkdtempSync(join(tmpdir(), 'repocare-mini-'));
        try {
          writeFileSync(join(dir, source), role === 'baseline' ? baseline : patched);
          writeFileSync(join(dir, test), sharedTestCode);
          const start = performance.now();
          const steps = [execute(target, dir, role === 'baseline' || entry.expectedState === 'still-failing' ? entry.failureSignal : undefined),
            execute(normal, dir, role === 'patched' ? entry.regressionSignal : undefined)];
          duration += performance.now() - start;
          history.push({index, environmentFingerprint, steps});
        } finally { rmSync(dir, {recursive: true, force: true}); }
      }
      metrics[role === 'baseline' ? 'baselineDurationMs' : 'patchedDurationMs'] = Math.round(duration);
      jobs.push({verificationRole: role, commitSha: baseSha, totalAttempts: history.length, attemptHistory: history,
        verification: {pairId, fingerprint, confirmedAt: generatedAt, confirmedRequirementIds: ['R1']},
        status: history.every(attempt => attempt.steps!.every(step => step.ok)) ? 'reproduced' : 'not-reproduced'});
    }
    record = {...common, metrics, context, jobs, provenance: 'local-fixture-replay', sourceIndex: 'evaluation/mini-benchmark/cases/' + id,
      date: generatedAt.slice(0,10), sourceSha256, summaryZh: '本地最小场景：' + entry.title + '；未运行上游仓库。',
      recordedState: entry.expectedState, expectedDecisionTone: entry.expectedState === 'improved' ? 'success' : 'danger', regressed: !!entry.regressionSignal};
  }
  const target = assessVerification(record.context, record.jobs), coverage = verificationCoverage(record.context, record.jobs);
  const regressed = coverage.results.some(result => result.regressed);
  assert.equal(target.state, record.recordedState, id);
  assert.equal(regressed, record.regressed, id);
  assert.equal(coverage.state, regressed ? 'failed' : 'passed', id);
  assert.equal(regressed || target.state === 'still-failing' ? 'danger' : target.state === 'improved' && coverage.state === 'passed' ? 'success' : 'unknown', record.expectedDecisionTone, id);
  console.log(id, target.state, coverage.state);
  return record;
}

const cases = spec.array().parse(catalog).map(replay);
const index: MiniBenchmarkIndex = {schemaVersion: 1, generatedAt, title: '跨生态双版同测试对照基准',
  scopeNote: '一份历史容器回执与十一组本地最小场景。仓库、版本和链接是背景参考：本地结果不证明这些上游提交存在相应缺陷，也不验证上游补丁。耗时含测试进程启动。治理队列为独立历史汇总。',
  totals: {cases: cases.length, pythonCases: cases.filter(row => row.ecosystem === 'python').length, nodeCases: cases.filter(row => row.ecosystem === 'node').length,
    verifiedPass: cases.filter(row => row.expectedDecisionTone === 'success').length, regressionsCaught: cases.filter(row => row.regressed).length,
    stillFailing: cases.filter(row => row.recordedState === 'still-failing').length, blocked: cases.filter(row => row.recordedState === 'blocked').length,
    totalPairedAttempts: cases.flatMap(row => row.jobs).reduce((sum, job) => sum + job.attemptHistory.length, 0)}, governanceCohort, cases};
const destination = join(root, 'public/evidence/benchmark-index.json');
const temporary = destination + '.' + process.pid + '.tmp';
try { writeFileSync(temporary, JSON.stringify(index, null, 2) + '\n'); renameSync(temporary, destination); }
finally { rmSync(temporary, {force: true}); }
