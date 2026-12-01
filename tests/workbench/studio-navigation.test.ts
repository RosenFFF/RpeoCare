import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getStudioModuleSpec,
  getStudioWorkspace,
  resolveStudioModule,
  STUDIO_WORKSPACES,
  studioModuleHref,
} from '../../src/shared/lib/studio-navigation';

test('Studio groups four deep-linked tools into two workspaces with review and 3D as defaults', () => {
  assert.deepEqual(
    STUDIO_WORKSPACES.map((workspace) => [workspace.id, workspace.modules.map((tool) => tool.id)]),
    [['quality', ['review', 'testing']], ['architecture', ['explore', 'api']]],
  );
  for (const workspace of STUDIO_WORKSPACES) {
    for (const tool of workspace.modules) {
      const url = new URL(studioModuleHref(tool.id), 'http://localhost');
      assert.equal(url.pathname, '/studio');
      assert.equal(resolveStudioModule(url.searchParams.get('panel')), tool.id);
      assert.equal(getStudioWorkspace(tool.id), workspace);
      assert.equal(getStudioModuleSpec(tool.id), tool);
    }
  }
});

test('tool handoffs round-trip source paths without forcing open the inspector', () => {
  const file = 'src/接口/a+b & [id]#文件.ts';
  for (const id of ['review', 'testing', 'api', 'explore'] as const) {
    const target = new URL(studioModuleHref(id, file), 'http://localhost');
    assert.equal(resolveStudioModule(target.searchParams.get('panel')), id);
    assert.equal(target.searchParams.get('file'), file);
    assert.equal(target.searchParams.get('drawer'), id === 'review' ? null : 'closed');
    assert.equal(new URL(studioModuleHref(id, file, true), 'http://localhost').searchParams.has('drawer'), false);
  }
});

test('resolveStudioModule maps sidebar panel params and legacy mode params cleanly', () => {
  assert.equal(resolveStudioModule(null, null), 'review');
  assert.equal(resolveStudioModule('review', null), 'review');
  assert.equal(resolveStudioModule('workbench', 'code-review'), 'review');

  assert.equal(resolveStudioModule('explore', null), 'explore');
  assert.equal(resolveStudioModule('workbench', 'architecture'), 'explore');
  assert.equal(resolveStudioModule(null, 'architecture'), 'explore');

  assert.equal(resolveStudioModule('testing', null), 'testing');
  assert.equal(resolveStudioModule('workbench', 'unit-tests'), 'testing');
  assert.equal(resolveStudioModule(null, 'testing'), 'testing');

  assert.equal(resolveStudioModule('api', null), 'api');
  assert.equal(resolveStudioModule('workbench', 'api-docs'), 'api');
});
