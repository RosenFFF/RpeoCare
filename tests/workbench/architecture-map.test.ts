import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapFilesAndEdges, mapLayer } from '../../src/features/studio/architecture-map-model';
import { analyzeModuleArchitecture } from '../../src/server/studio/analyzers';

test('different roles do not imply an import and similar file names are not merged', () => {
  const files = ['ui/page.tsx', 'api/route.ts', 'other/route.ts'].map(path => ({ path }));
  assert.deepEqual(mapFilesAndEdges(files, [], []).cleanEdges, []);
  const nodes = files.map((file, index) => ({ ...file, id: `node${index}` }));
  const edges = [{ from: 'node0', to: 'node1' }, { from: 'node0', to: 'node1' }, { from: 'route.ts', to: 'node2' }];
  assert.deepEqual(mapFilesAndEdges(files, nodes, edges).cleanEdges, [{ from: 'ui/page.tsx', to: 'api/route.ts' }]);
});

test('large maps retain connected files and the chosen source without counting off-screen links', () => {
  const files = Array.from({ length: 24 }, (_, index) => ({ path: `file${index}.ts` }));
  const edges = [{ from: 'file23.ts', to: 'file18.ts' }];
  const map = mapFilesAndEdges(files, [], edges, 'file20.ts');
  assert.equal(map.sourceList.length, 16);
  assert.ok(map.sourceList.some(file => file.path === 'file20.ts'));
  assert.deepEqual(map.cleanEdges, edges);
  assert.equal(mapLayer('tests/guard.spec.ts', '测试验证'), 'test');
  assert.equal(mapLayer('scripts/version.ts'), 'support');
});

test('the graph and its file markers distinguish responsibilities, not substrings or test outcomes', () => {
  const examples = [
    ['src/views/SignIn.vue', 'ui', 'ui'], ['app/routes/orders.tsx', 'ui', 'ui'], ['app/api/users/route.ts', 'entry', 'api'], ['src/orders/orderService.ts', 'service', 'service'],
    ['src/security/authorize.ts', 'security', 'security'], ['src/api/users.test.ts', 'test', 'test'], ['components/Guard.spec.tsx', 'test', 'test'],
    ['scripts/test_orders.py', 'test', 'test'], ['tools/author.ts', 'other', 'support'], ['lib/contest.ts', 'other', 'support'],
    ['scripts/inspect.py', 'other', 'support'], ['cli/main.py', 'other', 'support'], ['vite.config.ts', 'other', 'support'], ['api/transport.d.ts', 'other', 'support'],
  ] as const;
  const files = examples.map(([path]) => ({ path, language: 'typescript', content: '', size: 0 }));
  const route = { path: 'backend/web.py', language: 'python', content: '@app.get("/orders")\ndef list_orders(): return []', size: 45 };
  const graph = analyzeModuleArchitecture([...files, route], 'workspace');
  for (const [path, role, marker] of examples) {
    assert.equal(graph.nodes.find(node => node.path === path)?.layer, role, path);
    assert.equal(mapLayer(path.replaceAll('/', '\\')), marker, path);
  }
  assert.equal(graph.nodes.find(node => node.path === route.path)?.layer, 'entry');
  assert.equal(mapLayer(route.path, 'API 路由'), 'api');
  assert.equal(mapLayer('bin/entry.ts', '工程模块'), 'support');
  assert.deepEqual(graph.edges, []);
});
