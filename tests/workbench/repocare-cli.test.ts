import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import first from '../../public/evidence/dotenv-first.json';
import revised from '../../public/evidence/dotenv-revised.json';

const root = resolve(__dirname, '../..');
function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'repocare-m5-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}
function run(script: string, args: string[], cwd = root, env = process.env) {
  const result = spawnSync(process.execPath, [join(root, 'node_modules/tsx/dist/cli.mjs'), '--tsconfig', join(root, 'tsconfig.json'), join(root, 'scripts', script), ...args], {cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30000});
  assert.ifError(result.error);
  return result;
}
const cli = (...args: string[]) => run('repocare-cli.ts', args);

test('verify distinguishes complete evidence from a passing strict gate', () => {
  const benchmark = cli('verify', '--json');
  assert.equal(benchmark.status, 0, benchmark.stdout + benchmark.stderr);
  assert.equal(JSON.parse(benchmark.stdout).cases.length, 12);
  assert.equal(cli('verify', 'public/evidence/benchmark-index.json', '--strict-pass').status, 1);
  assert.equal(cli('verify', 'public/evidence/dotenv-first.json', '--strict-pass').status, 1);
  assert.equal(cli('verify', 'public/evidence/dotenv-revised.json', '--strict-pass').status, 0);
  assert.equal(cli('verify', 'public/evidence/dotenv-blocked.json').status, 0);
});

test('verify rejects structurally invalid inconclusive receipts and accepts both workbench envelopes', t => {
  const file = join(temporary(t), 'receipt.json');
  const damaged = structuredClone(first);
  damaged.jobs[0].attemptHistory[1].index = 1;
  damaged.jobs[0].attemptHistory[0].environmentFingerprint = 'different';
  writeFileSync(file, JSON.stringify(damaged));
  assert.equal(cli('verify', file).status, 1);
  writeFileSync(file, JSON.stringify({...revised, recordedState: 'still-failing'}));
  assert.equal(cli('verify', file).status, 1);
  for (const key of ['context','verification']) {
    writeFileSync(file, JSON.stringify({[key]: revised.context, jobs: revised.jobs}));
    assert.equal(cli('verify', file, '--strict-pass').status, 0);
  }
});

test('audit returns eight local checks without evaluating package scripts or ignored trees', t => {
  const dir = temporary(t);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({scripts: {test: 'does-not-exist'}}));
  for (const skip of ['.git','node_modules','.next','data','_local_archive']) {
    mkdirSync(join(dir, skip)); writeFileSync(join(dir, skip, 'ruff.toml'), '');
  }
  const result = cli('audit', dir, '--json');
  assert.equal(result.status, 0, result.stderr);
  const {checks} = JSON.parse(result.stdout) as {checks: {id: string; status: string; evidence: {path: string}[]}[]};
  assert.equal(checks.length, 8);
  assert.deepEqual(checks.find(check => check.id === 'test-entry')?.evidence.map(item => item.path), ['package.json']);
  assert.equal(checks.find(check => check.id === 'code-style')?.status, 'needs_attention');
});

test('historical preparation works without git or network and produces reviewable manifests', t => {
  const dir = temporary(t), fixture = 'evaluation/cattrs-800';
  mkdirSync(join(dir, fixture), {recursive: true});
  for (const file of ['case.json','checks.py','patched_disambiguators.py']) copyFileSync(join(root, fixture, file), join(dir, fixture, file));
  const offline = {...process.env, PATH: '', GIT_ALLOW_PROTOCOL: 'file'};
  const clean = run('replay-maintenance-case.ts', ['--prepare-only'], dir, offline);
  assert.equal(clean.status, 0, clean.stderr);
  assert.deepEqual(readdirSync(join(dir, 'data')), []);
  const result = run('replay-maintenance-case.ts', ['--prepare-only','--keep-prepared'], dir, offline);
  assert.equal(result.status, 0, result.stderr);
  const [child] = readdirSync(join(dir, 'data'));
  assert.match(child, /^public-replay-[a-f0-9-]+$/);
  const prepared = join(dir, 'data', child);
  assert.equal(existsSync(join(prepared, 'source')), false);
  const manifest = (role: string) => JSON.parse(readFileSync(join(prepared, role + '.json'), 'utf8'));
  assert.equal(manifest('baseline').plan.setup.at(-1).content, readFileSync(join(dir, fixture, 'checks.py'), 'utf8'));
  assert.equal(manifest('patched').plan.setup.at(-1).content, readFileSync(join(dir, fixture, 'patched_disambiguators.py'), 'utf8'));
});
