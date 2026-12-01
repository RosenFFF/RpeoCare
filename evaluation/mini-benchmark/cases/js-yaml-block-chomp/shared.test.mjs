import assert from 'node:assert/strict';
import test from 'node:test';
import { literal } from './subject.mjs';

test('target', () => {
  assert.equal(literal('|-\n  hello\n  world\n'), 'hello\nworld', 'YAML_STRIP_CHOMP');
});

test('normal', () => {
  assert.equal(literal('|\n  hello\n\n'), 'hello\n');
});
