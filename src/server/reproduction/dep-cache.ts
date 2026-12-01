import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { dependencyCommand } from '../../../reproduction/commands.mjs';
import type { ReproductionJob, VerificationStepResult } from '@/contracts/workbench';

const git = promisify(execFile);
const installsFor = (job: ReproductionJob) => job.plan.setup.filter(step => step.command && ['run-command', 'run-test'].includes(step.type) && dependencyCommand(step.command));
export function dependencyCacheKey(job: ReproductionJob, runnerImageId: string) {
  return createHash('sha256').update(JSON.stringify({ repoUrl: job.repoUrl, commitSha: job.commitSha, runnerImageId, workingDirectory: job.plan.workingDirectory || '.', installs: installsFor(job) })).digest('hex');
}
const contained = (root: string, target: string) => {
  const delta = relative(root, target);
  return delta !== '..' && !delta.startsWith('..' + sep) && !isAbsolute(delta);
};
const info = (file: string) => lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
async function directory(file: string) {
  if (!(await lstat(file)).isDirectory() || relative(resolve(file), await realpath(file)) !== '') throw new Error('不安全的依赖目录。');
}
async function inspectTree(root: string, file = root): Promise<void> {
  const entry = await lstat(file);
  if (entry.isSymbolicLink()) {
    const link = await readlink(file);
    if (file === root || isAbsolute(link) || !contained(root, resolve(dirname(file), link)) || !contained(root, await realpath(file))) throw new Error('依赖链接越界。');
  } else if (entry.isDirectory()) {
    for (const child of await readdir(file)) await inspectTree(root, join(file, child));
  } else if (file === root || !entry.isFile()) throw new Error('不支持的依赖目录条目。');
}
async function locations(root: string, job: ReproductionJob, workspace: string, imageId: string) {
  if (!imageId || !/^[a-f0-9]{40}$/i.test(job.commitSha || '')) throw new Error('提交或 Runner 镜像未固定。');
  const workdir = resolve(workspace, job.plan.workingDirectory || '.');
  if (!contained(workspace, workdir)) throw new Error('工作目录越界。');
  await directory(workdir);
  const cache = resolve(root, '_dep_cache');
  await mkdir(cache, { recursive: true }); await directory(cache);
  const key = dependencyCacheKey(job, imageId);
  const names = [...new Set(installsFor(job).map(step => step.command!.startsWith('npm ') ? 'node_modules' : '.repocare-python'))];
  if (!names.length) throw new Error('无依赖安装步骤。');
  return { cache, key, entry: join(cache, key), workdir, names };
}
function matchingSteps(job: ReproductionJob, steps: VerificationStepResult[]) {
  const installs = installsFor(job);
  return Array.isArray(steps) && steps.length === installs.length && installs.every((step, index) => steps[index]?.phase === 'dependencies' && steps[index].command === step.command && steps[index].ok === true && steps[index].code === 0);
}
const copy = (src: string, dest: string) => cp(src, dest, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });

export async function saveCachedDependencies(root: string, job: ReproductionJob, workspace: string, imageId: string, steps: VerificationStepResult[]) {
  let staging: string | undefined;
  try {
    const { cache, key, entry, workdir, names } = await locations(root, job, workspace, imageId);
    if (await info(entry) || !matchingSteps(job, steps)) return false;
    const { stdout } = await git('git', ['-c', 'core.fsmonitor=false', '-C', workspace, 'status', '--porcelain', '--untracked-files=no'], { timeout: 20000 });
    if (stdout.trim()) return false;
    staging = await mkdtemp(join(cache, 'pending-'));
    for (const name of names) {
      const source = join(workdir, name);
      await inspectTree(source); await copy(source, join(staging, name));
    }
    await writeFile(join(staging, 'meta.json'), JSON.stringify({ key, steps }));
    await rename(staging, entry); staging = undefined;
    const entries = await Promise.all((await readdir(cache)).filter(name => /^[a-f0-9]{64}$/.test(name)).map(async name => ({ name, time: (await lstat(join(cache, name))).mtimeMs })));
    for (const old of entries.sort((left, right) => right.time - left.time).slice(12)) await rm(join(cache, old.name), { recursive: true, force: true });
    return true;
  } catch { return false; } finally { if (staging) await rm(staging, { recursive: true, force: true }); }
}

async function cachedLayer(root: string, job: ReproductionJob, workspace: string, imageId: string) {
  const { key, entry, workdir, names } = await locations(root, job, workspace, imageId);
  await directory(entry);
  const meta = join(entry, 'meta.json'), details = await lstat(meta);
  if (!details.isFile() || details.size > 2_000_000) return undefined;
  const record = JSON.parse(await readFile(meta, 'utf8'));
  if (record.key !== key || !matchingSteps(job, record.steps)) return;
  for (const name of names) {
    if (await info(join(workdir, name))) return;
    await inspectTree(join(entry, name));
  }
  return { entry, workdir, names, steps: record.steps as VerificationStepResult[] };
}

export async function hasCachedDependencies(root: string, job: ReproductionJob, workspace: string, imageId: string) {
  try { return Boolean(await cachedLayer(root, job, workspace, imageId)); } catch { return false; }
}

export async function restoreCachedDependencies(root: string, job: ReproductionJob, workspace: string, imageId: string): Promise<VerificationStepResult[] | undefined> {
  let staging: string | undefined;
  const restored: string[] = [];
  try {
    const layer = await cachedLayer(root, job, workspace, imageId);
    if (!layer) return undefined;
    const { entry, workdir, names, steps } = layer;
    staging = await mkdtemp(join(workdir, '.repocare-restore-'));
    for (const name of names) await copy(join(entry, name), join(staging, name));
    for (const name of names) { const dest = join(workdir, name); await rename(join(staging, name), dest); restored.push(dest); }
    return steps;
  } catch {
    for (const dest of restored) await rm(dest, { recursive: true, force: true });
    return undefined;
  } finally { if (staging) await rm(staging, { recursive: true, force: true }); }
}
