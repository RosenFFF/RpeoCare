const shellSyntax = /[;&|><`$\n\r]|\.\.[\\/]|(?:^|\s)(?:sudo|su|ssh|scp|curl|wget|nc|ncat|powershell|cmd|bash|sh|docker|podman|kubectl)(?:\s|$)/i;
const scripts = /^(?:test(?::[a-z0-9:_-]+)?|build(?::[a-z0-9:_-]+)?|compile|lint|typecheck|check|dev|start|serve)$/i;

export function commandTokens(command) {
  if (typeof command !== 'string' || command.length > 500 || shellSyntax.test(command)) throw new Error('命令包含不允许的 shell 语法或超过长度限制。');
  const parts = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map(value => value.replace(/^(?:"([\s\S]*)"|'([\s\S]*)')$/, '$1$2')) || [];
  const [file, operation, module] = parts;
  if (!['npm', 'npx', 'node', 'python', 'python3', 'pytest', 'go'].includes(file)) throw new Error('命令入口不在允许列表。');
  if (file === 'npm' && !(['ci', 'install', 'test'].includes(operation) || operation === 'run' && scripts.test(module || ''))) throw new Error('npm 命令不在允许列表。');
  if (file === 'node' || file === 'npx' && operation === 'tsx') nodeTestPaths(parts);
  if (file === 'npx' && !(operation === 'playwright' && module === 'test' || operation === 'tsx' && module === '--test' || operation === 'vitest' && module === 'run')) throw new Error('npx 仅允许单次运行的测试工具。');
  if (file === 'npx' && operation === 'vitest') nodeTestPaths(parts);
  if (file === 'go' && operation !== 'test') throw new Error('Go 只允许 go test。');
  if (['python', 'python3'].includes(file)) {
    if (operation !== '-m' || !['pytest', 'unittest', 'pip'].includes(module)) throw new Error('Python 只允许测试模块或受限 pip 安装。');
    if (module === 'unittest') {
      for (let index = 3; index < parts.length; index++) {
        const target = parts[index].match(/^(?:\.\/)?((?:[A-Za-z_]\w*\/)*[A-Za-z_]\w*)\.py(?:(?:::|\.)([A-Za-z_]\w*)(?:::|\.)([A-Za-z_]\w*))?$/);
        if (!target) continue;
        const method = target[2] ? target.slice(2).join('.') : /^[A-Za-z_]\w*\.[A-Za-z_]\w*$/.test(parts[index + 1] || '') ? parts.splice(index + 1, 1)[0] : undefined;
        if (method) parts[index] = target[1].replaceAll('/', '.') + '.' + method;
      }
    }
    if (module === 'pip') {
      const args = parts.slice(3);
      const prefix = ['install', '--target', '.repocare-python', '--no-compile'];
      if (!prefix.every((value, index) => args[index] === value)) throw new Error('Python 安装需使用 --target .repocare-python --no-compile。');
      const tail = args.slice(prefix.length);
      const requirements = tail.length === 2 && tail[0] === '-r' && /^(?:requirements(?:[-.](?:dev|test))?\.txt)$/.test(tail[1]);
      const project = tail.length === 2 && tail[0] === '--no-build-isolation' && /^\.(?:\[[A-Za-z0-9][A-Za-z0-9_-]{0,39}(?:,[A-Za-z0-9][A-Za-z0-9_-]{0,39}){0,2}\])?$/.test(tail[1]);
      const group = tail.length === 2 && tail[0] === '--group' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(tail[1]);
      if (!requirements && !project && !group) throw new Error('Python 仅支持根目录 requirements、根项目及已声明扩展，或单个根目录依赖组。');
    }
  }
  return parts;
}

export function dependencyCommand(command) {
  const parts = commandTokens(command);
  return parts[0] === 'npm' && ['ci', 'install'].includes(parts[1]) || ['python', 'python3'].includes(parts[0]) && parts[2] === 'pip';
}

export function pytestCommand(command) {
  const parts = commandTokens(command);
  return parts[0] === 'pytest' || ['python', 'python3'].includes(parts[0]) && parts[1] === '-m' && parts[2] === 'pytest';
}

const relative = /^(?:\.\/)?(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[\w@./ -]+$/;

export function nodeTestPaths(parts) {
  const tsx = parts[0] === 'npx' && parts[1] === 'tsx', vitest = parts[0] === 'npx' && parts[1] === 'vitest';
  const args = parts.slice(parts[0] === 'node' ? 1 : 3);
  let testMode = vitest || tsx && parts[2] === '--test';
  const paths = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith('-')) {
      if (!testMode || !relative.test(arg)) throw new Error('命令不在允许列表：需要测试模式和工作区相对路径。');
      paths.push(arg);
      continue;
    }
    if (paths.length && !vitest) throw new Error('Node 测试选项必须放在测试路径之前。');
    if (!vitest && arg === '--test') { testMode = true; continue; }
    if (!vitest && arg === '--experimental-strip-types') continue;
    const [flag, ...rest] = arg.split('=');
    if ((!vitest && ['--test-name-pattern', '--test-reporter'].includes(flag)) || (tsx && flag === '--tsconfig') || (vitest && ['-t', '--testNamePattern', '--reporter'].includes(flag))) {
      const value = rest.length ? rest.join('=') : args[++index];
      if (!value || value.startsWith('-') || flag === '--tsconfig' && !relative.test(value)
        || flag === '--test-reporter' && !['tap', 'spec', 'dot', 'junit', 'lcov'].includes(value)
        || flag === '--reporter' && !['default', 'verbose', 'dot', 'json', 'junit'].includes(value)) throw new Error('不支持此测试选项值。');
      continue;
    }
    throw new Error('测试选项不在允许列表。');
  }
  if (!testMode) throw new Error('node 只允许 --test。');
  return paths;
}

export function pythonUnittestCommand(command) {
  const [file, operation, module] = commandTokens(command);
  return ['python', 'python3'].includes(file) && operation === '-m' && module === 'unittest';
}

export function nodeTestCommand(command) {
  const [file, operation, module] = commandTokens(command);
  return file === 'node' || file === 'npx' && ['tsx', 'vitest'].includes(operation)
    || file === 'npm' && (operation === 'test' || operation === 'run' && /^test(?::|$)/i.test(module));
}

export function verificationTestCommand(command) {
  return pytestCommand(command) || pythonUnittestCommand(command) || nodeTestCommand(command);
}
