import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dependencyCacheKey, saveCachedDependencies, restoreCachedDependencies } from '../../src/server/reproduction/dep-cache';
import type { ReproductionJob, VerificationStepResult } from '../../src/contracts/workbench';

test('dependency layers are pinned, isolated copies and refuse dirty trees and escaping links', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'repocare-layer-'))); t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace'), workdir = join(workspace, 'pkg'); await mkdir(workdir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: workspace }); git('init', '-q');
  const tracked = join(workspace, 'source'); await writeFile(tracked, 'pinned'); git('add', 'source'); git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture');
  const commands = ['npm ci', 'python3 -m pip install --target .repocare-python --no-compile -r requirements.txt'];
  const job = { repoUrl: 'https://github.com/example/project', commitSha: git('rev-parse', 'HEAD').toString().trim(), plan: { workingDirectory: 'pkg', setup: commands.map(command => ({ type: 'run-command', command })) } } as ReproductionJob;
  const steps: VerificationStepResult[] = commands.map(command => ({ type: 'run-command', phase: 'dependencies', command, ok: true, code: 0 }));
  const image = 'pinned-image', key = dependencyCacheKey(job, image), names = ['node_modules', '.repocare-python'];
  const restore = () => restoreCachedDependencies(root, job, workspace, image);
  assert.equal(await restore(), undefined);
  for (const name of names) { await mkdir(join(workdir, name)); await writeFile(join(workdir, name, 'test'), name); }
  await writeFile(tracked, 'dirty'); assert.equal(await saveCachedDependencies(root, job, workspace, image, steps), false);
  git('restore', 'source'); assert.equal(await saveCachedDependencies(root, job, workspace, image, steps), true);
  for (const name of names) await rm(join(workdir, name), { recursive: true });
  assert.deepEqual(await restore(), steps);
  for (const name of names) { assert.equal(await readFile(join(workdir, name, 'test'), 'utf8'), name); await writeFile(join(workdir, name, 'test'), 'changed'); await rm(join(workdir, name), { recursive: true }); }
  assert.deepEqual(await restore(), steps); assert.equal(await readFile(join(workdir, 'node_modules', 'test'), 'utf8'), 'node_modules');
  for (const name of names) await rm(join(workdir, name), { recursive: true });
  assert.notEqual(key, dependencyCacheKey(job, 'other-image'));
  for (const modified of [{ ...job, repoUrl: 'other' }, { ...job, commitSha: 'other' }, { ...job, plan: { ...job.plan, workingDirectory: '.' } }, { ...job, plan: { ...job.plan, setup: job.plan.setup.slice(1) } }]) assert.notEqual(key, dependencyCacheKey(modified, image));
  assert.equal(await restoreCachedDependencies(root, job, workspace, 'other-image'), undefined);
  await symlink(workspace, join(root, '_dep_cache', key, 'node_modules', 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await restore(), undefined); await assert.rejects(readFile(join(workdir, '.repocare-python', 'test')));
});
