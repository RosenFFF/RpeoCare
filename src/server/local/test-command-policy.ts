import type {
  LocalVerificationEcosystem,
  LocalVerificationFramework,
} from '../../contracts/local-dev';

/**
 * 本机受控测试命令白名单解析与安全校验（单一权威来源）。
 * 严禁任何 shell 元字符、危险注入标志（-e/-r/--require/--config/-exec 等）或仓外路径穿越。
 */

export interface ParsedLocalTestCommand {
  command: string;
  tokens: string[];
  framework: LocalVerificationFramework;
  ecosystem: LocalVerificationEcosystem;
}

const commandShellCharacters = /[;&|`$><\n\r]/;
const commandLimit = 500;

const FORBIDDEN_TEST_FLAGS = new Set([
  '--eval',
  '-e',
  '--print',
  '-p',
  '--require',
  '-r',
  '--import',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '--env-file-if-exists',
  '-c',
  '--config',
  '--import-mode',
  '--inspect',
  '--inspect-brk',
  '--inspect-port',
  '--inspect-wait',
  '-o',
  '--override-ini',
  '--rootdir',
  '--confcutdir',
  '--root',
  '--dir',
]);

function assertSafeTestFlags(args: string[]) {
  for (const raw of args) {
    if (!raw.startsWith('-')) continue;
    if (raw === '--') {
      throw new Error('测试命令不允许使用 -- 分隔符透传非白名单参数。');
    }
    const flagName = raw.split('=', 1)[0].toLowerCase();
    if (FORBIDDEN_TEST_FLAGS.has(flagName) || /^-(?:e|p|r|c|o).+/i.test(raw)) {
      throw new Error(`测试命令包含不在安全白名单内的危险参数标志：${flagName}`);
    }
  }
}

function assertSafeGoTestArgs(args: string[]) {
  const forbiddenGoFlags = new Set([
    '-exec', '--exec', '-toolexec', '--toolexec', '-overlay', '--overlay',
    '-modfile', '--modfile', '-o', '-c', '-work', '--work',
    '-ccflags', '--ccflags', '-gcflags', '--gcflags', '-ldflags', '--ldflags',
    '-asmflags', '--asmflags', '-gccgoflags', '--gccgoflags',
  ]);
  const allowedGoValueFlags = new Set(['-run', '--run', '-timeout', '--timeout', '-count', '--count']);
  const allowedGoBoolFlags = new Set(['-v', '--v', '-short', '--short', '-race', '--race', '-failfast', '--failfast']);

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--') throw new Error('go test 不允许使用 -- 透传非白名单参数。');
    if (token.startsWith('-')) {
      const [rawFlag, inlineVal] = token.split('=', 2);
      const flag = rawFlag.toLowerCase();
      if (forbiddenGoFlags.has(flag)) {
        throw new Error(`go test 包含被禁止的高危参数标志：${flag}`);
      }
      if (allowedGoBoolFlags.has(flag)) continue;
      if (allowedGoValueFlags.has(flag)) {
        const val = inlineVal !== undefined ? inlineVal : args[++i];
        if (!val || val.startsWith('-') || !/^[A-Za-z0-9_./^$|()*+?[\]-]+$/.test(val)) {
          throw new Error(`go test 参数 ${flag} 的取值不在安全范围内。`);
        }
        continue;
      }
      throw new Error(`go test 参数不在安全白名单内：${flag}`);
    }
    if (
      token !== '.' &&
      token !== './...' &&
      (!token.startsWith('./') || token.split('/').includes('..') || !/^\.\/[A-Za-z0-9_./-]+$/.test(token))
    ) {
      throw new Error(`go test 包路径必须是 "."、"./..." 或 "./" 开头的仓库内安全包路径：${token}`);
    }
  }
}

function assertSafeCargoTestArgs(args: string[]) {
  const forbiddenCargoFlags = new Set([
    '--config', '-z', '--manifest-path', '--target-dir', '--out-dir', '--rustc',
  ]);
  const allowedCargoBoolFlags = new Set([
    '--lib', '--bins', '--tests', '--doc', '--offline', '--frozen',
    '--locked', '--quiet', '-q', '--no-fail-fast',
  ]);
  const allowedCargoValueFlags = new Set(['--test', '--bin']);

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--') throw new Error('cargo test 不允许使用 -- 透传非白名单运行器参数。');
    if (token.startsWith('-')) {
      const [rawFlag, inlineVal] = token.split('=', 2);
      const flag = rawFlag.toLowerCase();
      if (forbiddenCargoFlags.has(flag) || rawFlag.startsWith('-Z')) {
        throw new Error(`cargo test 包含被禁止的高危参数标志：${rawFlag}`);
      }
      if (allowedCargoBoolFlags.has(flag)) continue;
      if (allowedCargoValueFlags.has(flag)) {
        const val = inlineVal !== undefined ? inlineVal : args[++i];
        if (!val || val.startsWith('-') || !/^[A-Za-z0-9_-]+$/.test(val)) {
          throw new Error(`cargo test 参数 ${rawFlag} 的目标名格式不安全。`);
        }
        continue;
      }
      throw new Error(`cargo test 参数不在安全白名单内：${rawFlag}`);
    }
    if (!/^[A-Za-z0-9_:.-]+$/.test(token)) {
      throw new Error(`cargo test 过滤词格式不安全：${token}`);
    }
  }
}

/** 严格解析并校验单条受控测试命令；不在安全白名单内则抛出中文错误。 */
export function parseLocalTestCommand(command: string): ParsedLocalTestCommand {
  if (typeof command !== 'string' || command.length === 0 || command.length > commandLimit || commandShellCharacters.test(command)) {
    throw new Error('命令包含不允许的 shell 元字符或超过长度限制。');
  }
  const tokens: string[] = [];
  const tokenPattern = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|([^\s]+)/g;
  let match: RegExpExecArray | null;
  let consumed = 0;
  while ((match = tokenPattern.exec(command))) {
    if (match.index !== consumed && command.slice(consumed, match.index).trim() !== '') throw new Error('命令参数格式无效。');
    tokens.push(match[1] ?? match[2] ?? match[3]);
    consumed = tokenPattern.lastIndex;
  }
  if (command.slice(consumed).trim() || !tokens.length) throw new Error('命令参数格式无效。');
  const executable = tokens[0].toLowerCase();
  const isRelativeTestPath = (value: string) =>
    value.length > 0 &&
    !value.startsWith('-') &&
    !value.startsWith('/') &&
    !/^[A-Za-z]:[\\/]/.test(value) &&
    !value.split(/[\\/]/).includes('..');
  const nodePaths = (start: number) => {
    assertSafeTestFlags(tokens.slice(1));
    const paths = tokens.slice(start).filter(value => !value.startsWith('-'));
    if (!paths.length || paths.some(path => !isRelativeTestPath(path))) {
      throw new Error('测试命令必须指定仓库内的相对测试路径。');
    }
  };

  let framework: LocalVerificationFramework;
  let ecosystem: LocalVerificationEcosystem;
  if (executable === 'node' && tokens[1] === '--test') {
    nodePaths(2);
    framework = 'node-test';
    ecosystem = 'node';
  } else if ((executable === 'npx' || executable === 'tsx') && tokens[1] === 'tsx' && tokens[2] === '--test') {
    nodePaths(3);
    framework = 'tsx-test';
    ecosystem = 'node';
  } else if (executable === 'tsx' && tokens[1] === '--test') {
    nodePaths(2);
    framework = 'tsx-test';
    ecosystem = 'node';
  } else if (
    (executable === 'npx' || executable === 'vitest') &&
    ((executable === 'npx' && tokens[1] === 'vitest' && tokens[2] === 'run') || (executable === 'vitest' && tokens[1] === 'run'))
  ) {
    nodePaths(executable === 'npx' ? 3 : 2);
    framework = 'vitest';
    ecosystem = 'node';
  } else if (
    executable === 'npm' &&
    ((tokens.length === 2 && tokens[1] === 'test') ||
      (tokens.length === 3 && tokens[1] === 'run' && /^test(?::[A-Za-z0-9._-]+)?$/.test(tokens[2] || '')))
  ) {
    framework = 'node-test';
    ecosystem = 'node';
  } else if (executable === 'pytest') {
    assertSafeTestFlags(tokens.slice(1));
    if (tokens.slice(1).some(token => !token.startsWith('-') && !isRelativeTestPath(token))) {
      throw new Error('pytest 测试命令路径必须是仓库内的安全相对路径（不在白名单范围）。');
    }
    framework = 'pytest';
    ecosystem = 'python';
  } else if ((executable === 'python' || executable === 'python3') && tokens[1] === '-m' && tokens[2] === 'pytest') {
    assertSafeTestFlags(tokens.slice(3));
    if (tokens.slice(3).some(token => !token.startsWith('-') && !isRelativeTestPath(token))) {
      throw new Error('pytest 路径必须是仓库内相对路径。');
    }
    framework = 'pytest';
    ecosystem = 'python';
  } else if ((executable === 'python' || executable === 'python3') && tokens[1] === '-m' && tokens[2] === 'unittest') {
    assertSafeTestFlags(tokens.slice(3));
    if (tokens.slice(3).some(token => !token.startsWith('-') && (!isRelativeTestPath(token) || !/^[A-Za-z0-9_./-]+$/.test(token)))) {
      throw new Error('unittest 参数无效。');
    }
    framework = 'unittest';
    ecosystem = 'python';
  } else if (executable === 'go' && tokens[1] === 'test') {
    assertSafeGoTestArgs(tokens.slice(2));
    framework = 'go-test';
    ecosystem = 'go';
  } else if (executable === 'cargo' && tokens[1] === 'test') {
    assertSafeCargoTestArgs(tokens.slice(2));
    framework = 'cargo-test';
    ecosystem = 'rust';
  } else {
    throw new Error('命令入口不在受控测试白名单内。');
  }
  return { command, tokens, framework, ecosystem };
}

/** 尝试按受控测试白名单校验命令；不合法时返回 null 而非抛错。 */
export function tryParseLocalTestCommand(command: string): ParsedLocalTestCommand | null {
  try {
    return parseLocalTestCommand(command.trim());
  } catch {
    return null;
  }
}
