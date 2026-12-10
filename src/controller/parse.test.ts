import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseFactoryCommand } from './parse.ts';

test('return takes a ticket and an optional note', () => {
  assert.deepEqual(parseFactoryCommand('return proj-123'), {
    kind: 'return',
    note: null,
    ref: 'proj-123',
  });
  assert.deepEqual(parseFactoryCommand('return proj-123 "Store it in the URL."'), {
    kind: 'return',
    note: 'Store it in the URL.',
    ref: 'proj-123',
  });
  assert.deepEqual(parseFactoryCommand('return proj-123 keep the old column'), {
    kind: 'return',
    note: 'keep the old column',
    ref: 'proj-123',
  });
  assert.deepEqual(parseFactoryCommand('return proj-123 ""'), {
    kind: 'return',
    note: null,
    ref: 'proj-123',
  });
  assert.equal(parseFactoryCommand('return').kind, 'invalid');
});
