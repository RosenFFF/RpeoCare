#!/usr/bin/env node
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 统一委托给 bin/repocare.cjs：显式绑定 RepoCare 自身 tsconfig.json、抑制 SQLite 实验警告并规范异常退出码
const currentDir = typeof __dirname === 'string' ? __dirname : dirname(fileURLToPath(import.meta.url));
const entryPath = resolve(currentDir, '../bin/repocare.cjs');
const requireFromEntry = createRequire(entryPath);
requireFromEntry(entryPath);
