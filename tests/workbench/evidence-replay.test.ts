import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import benchmark from '../../public/evidence/benchmark-index.json';
import type { MiniBenchmarkIndex } from '../../src/contracts/benchmark';
import { assessVerification, verificationCoverage } from '../../src/shared/lib/maintenance-verification';
import { evidenceCases, replayEvidence } from '../../src/features/evidence/cases';

const sources = [
  '3040311597b667d3fffd2229794a50a90aa7b636022456f2192a2ab85be430ca',
  '3be7d08006ffb379c2e12a551ed110087428ed3bd5146fb2397c5198b7777032',
  '54fdd34dca2ff982dd86e171975a5f79b48ce2ad639a009d8ce6abc06a95862f',
];

test('python-dotenv #256: current verifier agrees with three distinct archived execution records', () => {
  assert.equal(evidenceCases.length, sources.length);
  for (const [index, { record }] of evidenceCases.entries()) {
    const result = replayEvidence(record);
    assert.equal(record.sourceSha256, sources[index]);
    assert.equal(record.context.baseSha, '784102284471252f418e797c1874a00063426210');
    assert.equal(result.assessment.state, record.recordedState);
    assert.deepEqual(record.jobs.map(job => job.verificationRole), ['baseline', 'patched']);
    for (const job of record.jobs) {
      assert.equal(job.verification?.fingerprint, record.context.fingerprint);
      assert.deepEqual(job.attemptHistory.map(attempt => attempt.index), [1, 2, 3]);
    }
  }
});

test('first candidate passes the target but regresses on override=False; the revised and blocked runs stay distinct', () => {
  const [first, revised, blocked] = evidenceCases.map(({ record }) => replayEvidence(record));
  assert.equal(first.title, '候选引入回归');
  assert.deepEqual(first.rows[0].baseline, Array(3).fill('断言失败'));
  assert.deepEqual(first.rows[0].candidate, Array(3).fill('通过'));
  const normal = first.rows.find(row => row.command.includes('::test_override_false'))!;
  assert.deepEqual(normal.baseline, Array(3).fill('通过'));
  assert.deepEqual(normal.candidate, Array(3).fill('断言失败'));
  assert.equal(revised.title, '所列检查通过');
  assert.ok(revised.rows.every(row => row.candidate.every(value => value === '通过')));
  assert.equal(blocked.assessment.state, 'blocked');
  assert.ok(blocked.rows.every(row => [...row.baseline, ...row.candidate].every(value => value === '受阻')));
});

test('incomplete evidence cannot be promoted by a success status on the job', () => {
  const copy = () => structuredClone(evidenceCases[1].record);
  const missing = copy();
  missing.jobs[1].attemptHistory[1].steps!.pop();
  assert.equal(replayEvidence(missing).assessment.state, 'inconclusive');
  const duplicate = copy();
  duplicate.jobs[0].attemptHistory[1].index = 1;
  assert.equal(replayEvidence(duplicate).coverage.state, 'unknown');
  assert.equal(replayEvidence(duplicate).assessment.state, 'inconclusive');
  const env = copy();
  for (const job of env.jobs) for (const attempt of job.attemptHistory) attempt.environmentFingerprint = '';
  assert.equal(replayEvidence(env).assessment.state, 'inconclusive');
  const noExit = copy();
  delete noExit.jobs[1].attemptHistory[0].steps![0].code;
  assert.equal(replayEvidence(noExit).assessment.state, 'inconclusive');
  const interrupted = copy();
  Object.assign(interrupted.jobs[1].attemptHistory[0].steps![0], { code: 4, ok: false, failureKind: 'collection' });
  assert.equal(replayEvidence(interrupted).assessment.state, 'blocked');
});

const index = benchmark as MiniBenchmarkIndex;

test('mini-benchmark: twelve paired receipts retain their observed states and complete attempts', () => {
  assert.deepEqual(index.totals, {cases: 12, pythonCases: 6, nodeCases: 6, verifiedPass: 9, regressionsCaught: 2, stillFailing: 1, blocked: 0, totalPairedAttempts: 72});
  assert.equal(index.cases.length, 12);
  assert.equal(new Set(index.cases.map(row => row.id)).size, 12);
  assert.equal(index.cases.filter(row => row.ecosystem === 'python').length, 6);
  assert.equal(index.cases.filter(row => row.ecosystem === 'node').length, 6);
  assert.deepEqual(['pytest','unittest','node-test','tsx-test'].map(name => index.cases.filter(row => row.framework === name).length), [5,1,4,2]);
  let passed = 0, regressed = 0, failing = 0, attempts = 0;
  for (const row of index.cases) {
    const assessment = assessVerification(row.context, row.jobs), coverage = verificationCoverage(row.context, row.jobs);
    assert.equal(assessment.state, row.recordedState, row.id);
    assert.equal(coverage.results.some(result => result.regressed), row.regressed, row.id);
    assert.deepEqual(row.jobs.map(job => job.verificationRole), ['baseline','patched']);
    for (const job of row.jobs) {
      assert.deepEqual(job.attemptHistory.map(attempt => attempt.index), [1,2,3]);
      attempts += job.attemptHistory.length;
    }
    if (assessment.state === 'improved' && coverage.state === 'passed') passed++;
    if (row.regressed) regressed++;
    if (assessment.state === 'still-failing') failing++;
    if (row.provenance === 'local-fixture-replay') {
      assert.ok(row.metrics.baselineDurationMs > 0 && row.metrics.patchedDurationMs > 0);
      const extension = row.ecosystem === 'python' ? 'py' : row.framework === 'tsx-test' ? 'ts' : 'mjs';
      const files = ['subject.' + extension, 'patched.' + extension, row.context.sharedTestPaths[0]].map(name => readFileSync(resolve(__dirname, '../../evaluation/mini-benchmark/cases', row.id, name), 'utf8'));
      assert.equal(files[2], row.sharedTestCode);
      assert.equal(createHash('sha256').update(JSON.stringify(files)).digest('hex'), row.sourceSha256);
    }
  }
  assert.deepEqual([passed, regressed, failing, attempts], [9,2,1,72]);
});

test('governance cohort is a separate 40-repository, 320-check historical aggregate', () => {
  const cohort = index.governanceCohort;
  assert.deepEqual(cohort.languages, {Python: 10, JavaScript: 10, Go: 10, Rust: 10});
  assert.deepEqual([cohort.totalRepositories, cohort.categories.length, cohort.totalChecks], [40,8,320]);
  assert.deepEqual([cohort.passed, cohort.needsAttention, cohort.undetermined], [207,79,34]);
  for (const category of cohort.categories) assert.equal(category.detected + category.needsAttention + category.undetermined, 40);
  for (const key of ['detected', 'needsAttention', 'undetermined'] as const) {
    assert.equal(cohort.categories.reduce((sum, row) => sum + row[key], 0), cohort[key === 'detected' ? 'passed' : key]);
  }
  assert.equal(cohort.passed + cohort.needsAttention + cohort.undetermined, cohort.totalChecks);
  assert.deepEqual([cohort.repeatConsistency, cohort.draftReauditPassed, cohort.draftedFiles], ['320/320',66,66]);
});
