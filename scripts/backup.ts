import { loadEnvConfig } from '@next/env';
import { DatabaseSync, backup } from 'node:sqlite';
import { mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';

loadEnvConfig(process.cwd());
async function main() {
  const source = resolve(process.env.REPOCARE_DB_PATH || 'data/repocare.sqlite');
  const args = process.argv.slice(2);
  const includeKey = args.includes('--include-key');
  const destination = resolve(args.find(arg => arg !== '--include-key') || `backups/${new Date().toISOString().replace(/[:.]/g, '-')}`);
  const targetKey = join(destination, '.model-key');
  if (!includeKey && existsSync(targetKey)) throw new Error('目标目录已有主密钥，请使用新的备份目录。');
  mkdirSync(destination, { recursive: true });
  const database = new DatabaseSync(source, { readOnly: true });
  try { await backup(database, join(destination, 'repocare.sqlite')); }
  finally { database.close(); }
  const key = join(dirname(source), '.model-key');
  if (includeKey && !process.env.REPOCARE_MASTER_KEY && existsSync(key)) {
    console.warn('安全警告：本次备份同时包含数据库和主密钥，请加密保管，不要上传或共享。');
    copyFileSync(key, targetKey);
  }
  console.log('备份已保存：' + destination);
}
main().catch(() => { console.error('备份失败，请检查数据库、备份目录是否含有主密钥以及存储权限。'); process.exitCode = 1; });
