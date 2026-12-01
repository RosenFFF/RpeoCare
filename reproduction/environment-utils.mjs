import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';

async function info(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export async function dependencyFingerprint(workdir, python) {
  const digest = createHash('sha256');
  if (python) digest.update(JSON.stringify(python));
  let hasNodeManifest = false;
  for (const name of ['package-lock.json', 'node_modules/.package-lock.json', 'package.json']) {
    if (name.startsWith('node_modules/') && !(await info(resolve(workdir, 'node_modules')))?.isDirectory()) continue;
    const path = resolve(workdir, name);
    if (!(await info(path))?.isFile()) continue;
    const fileHash = createHash('sha256');
    for await (const chunk of createReadStream(path)) fileHash.update(chunk);
    digest.update(name).update(fileHash.digest());
    hasNodeManifest = true;
  }
  return python || hasNodeManifest ? digest.digest('hex') : 'unavailable';
}
