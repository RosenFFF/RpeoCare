import assert from 'node:assert/strict';
import test from 'node:test';
import { parse } from './subject.mjs';

test('target', () => {
  const args = parse(['--', '-v']);
  assert.deepEqual([args.verbose, args.v, args._], [false, false, ['-v']], 'MINIMIST_ALIAS_DEFAULT');
});

test('normal', () => {
  const args = parse(['--verbose'], '__proto__');
  assert.equal(Object.getPrototypeOf(args), null);
  assert.equal(args.verbose, true);
  assert.equal({}.verbose, undefined);
});
