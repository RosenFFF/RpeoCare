import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { nodeTestCommand, pytestCommand, pythonUnittestCommand } from './commands.mjs';

export function appendBounded(current, chunk) {
  const text = current + chunk;
  return text.length <= 7000 ? text : text.slice(0, 2500) + '\n…\n' + text.slice(-4500);
}

export function classifyFailure(command, code, output, workdir, dependencyInstall = false) {
  if (dependencyInstall) return code === 0 ? undefined : 'dependencies';
  const otherRunner = pythonUnittestCommand(command) || nodeTestCommand(command);
  const empty = otherRunner && /(?:^|\n)\s*(?:(?:#|ℹ)\s*tests\s+0\b|(?:Ran\s+)?0 tests?\b|No test files found\b)/im.test(output);
  if (code === 0) return empty ? 'collection' : undefined;
  const missing = output.match(/ModuleNotFoundError:\s*No module named ['"]([\w.]+)['"]/);
  if (missing) {
    const top = missing[1].split('.')[0];
    if (![workdir, join(workdir, 'src')].some(root => existsSync(join(root, top)) || existsSync(join(root, top + '.py')))) return 'dependencies';
  }
  if (/(?:Cannot find (?:package|module)|Failed to resolve import)\s+['"](?:@[\w.-]+\/)?[\w-][\w./-]*['"]/i.test(output)) return 'dependencies';
  if (pytestCommand(command)) return code === 1 ? 'assertion' : [2, 3, 4, 5].includes(code) ? 'collection' : 'unknown';
  if (otherRunner) {
    if (empty || /(?:^|\n)\s*(?:#\s*)?(?:SyntaxError:|ImportError:|ModuleNotFoundError:)|Failed to import test module|ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_FILE_EXTENSION|Transform failed with \d+ errors?|Failed to parse source for import analysis|Cannot find module|Cannot find package|Failed to load url/im.test(output)) return 'collection';
    return code === 1 ? 'assertion' : 'unknown';
  }
  return 'unknown';
}
