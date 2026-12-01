import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { spaceLayout, streamCurve } from '../../src/features/studio/architecture-space';

test('a sparse import graph sets a stable focus without adding a hub or changing file count', () => {
  const files = ['view', 'route', 'store', 'notes'].map((path, index) => ({ path, degree: [1, 2, 1, 0][index] }));
  const edges = [{ from: 'view', to: 'route' }, { from: 'route', to: 'store' }];
  for (const portrait of [false, true]) {
    const layout = spaceLayout(files, edges, portrait);
    assert.deepEqual(layout, spaceLayout([...files].reverse(), edges, portrait));
    assert.equal(layout[0].path, 'route');
    assert.equal(layout.length, files.length);
    assert.ok(layout.find(file => file.path === 'view')!.position.x < layout.find(file => file.path === 'store')!.position.x);
    const [source, target] = layout;
    const curve = streamCurve(source, target, layout);
    assert.ok(curve.getPoint(0).distanceTo(source.position) < source.radius);
    assert.ok(curve.getPoint(1).distanceTo(target.position) < target.radius);
    assert.ok(curve.getPoint(0.5).distanceTo(source.position.clone().lerp(target.position, 0.5)) > 0.2);
    assert.ok(curve.getPoint(0).distanceTo(source.position) < curve.getPoint(1).distanceTo(source.position));
  }
});

test('empty and isolated files need no fake links; both layouts keep full maps separated', () => {
  assert.deepEqual(spaceLayout([], [], false), []);
  assert.equal(spaceLayout([{ path: 'only.ts', degree: 0 }], [], true).length, 1);
  for (const count of [4, 7, 10, 16]) for (const portrait of [false, true]) {
    const placed = spaceLayout(Array.from({ length: count }, (_, index) => ({ path: `file${index}`, degree: 0 })), [], portrait);
    for (const file of placed) for (const other of placed) if (file !== other) {
      assert.ok(Math.hypot(file.position.x - other.position.x, file.position.y - other.position.y) > 0.85 * (file.radius + other.radius));
    }
  }
});
