#!/usr/bin/env node
'use strict';

// 抑制 Node.js 24 加载 node:sqlite 时向 stderr 输出的实验特性警告，确保 JSON / SARIF / TUI 输出纯净
const originalEmitWarning = process.emitWarning;
process.emitWarning = function emitWarningFiltered(warning, ...args) {
  const message = typeof warning === 'string'
    ? warning
    : warning && typeof warning.message === 'string'
      ? warning.message
      : '';
  const firstArg = args[0];
  const warningType = typeof firstArg === 'string'
    ? firstArg
    : firstArg && typeof firstArg === 'object' && typeof firstArg.type === 'string'
      ? firstArg.type
      : warning && typeof warning === 'object' && typeof warning.name === 'string'
        ? warning.name
        : '';
  if (
    (warningType === 'ExperimentalWarning' || !warningType) &&
    /SQLite is an experimental feature/i.test(message)
  ) {
    return;
  }
  return originalEmitWarning.call(this, warning, ...args);
};

const { resolve } = require('node:path');
const { register: registerCjs } = require('tsx/cjs/api');
const { register: registerEsm } = require('tsx/esm/api');

// 编程式同时激活 tsx 的 ESM 与 CJS 加载器，绑定 RepoCare 自身 tsconfig.json 并保留完整 TTY Raw Mode
const tsconfigPath = resolve(__dirname, '../tsconfig.json');
const unregisterEsm = registerEsm({ tsconfig: tsconfigPath });
const unregisterCjs = registerCjs({ tsconfig: tsconfigPath });

let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try { unregisterCjs(); } catch { /* 忽略重复卸载 */ }
  try { unregisterEsm(); } catch { /* 忽略重复卸载 */ }
}

const { runCli } = require('../src/cli/index.ts');

Promise.resolve(runCli(process.argv.slice(2)))
  .then((exitCode) => {
    cleanup();
    process.exitCode = typeof exitCode === 'number' ? exitCode : 0;
  })
  .catch((error) => {
    cleanup();
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`执行失败：${message}\n`);
    process.exitCode = 1;
  });
