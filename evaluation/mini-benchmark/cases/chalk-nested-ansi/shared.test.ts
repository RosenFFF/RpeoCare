import assert from 'node:assert/strict';
import test from 'node:test';
import { style } from './subject';

test('target', () => {
  const nested = style('one ' + style('two', 34, 39) + ' three', 31, 39);
  assert.equal(nested, '\x1b[31mone \x1b[34mtwo\x1b[31m three\x1b[39m', 'CHALK_RESTORE_COLOR');
});

test('normal', () => {
  assert.equal(style('plain', 31, 39), '\x1b[31mplain\x1b[39m');
});
