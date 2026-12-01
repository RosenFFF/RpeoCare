import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Mesh, Raycaster, Vector3 } from 'three';
import { architectureGlyph, architectureMaterials } from '../../src/features/studio/architecture-glyphs';

test('the browser model exposes its screen, controls and sidebar in front of the casing', () => {
  const materials = architectureMaterials();
  const view = architectureGlyph('ui', materials);
  view.rotation.set(0, 0, 0); view.updateMatrixWorld(true);
  function frontAt(x: number, y: number) {
    const ray = new Raycaster(new Vector3(x, y, 2), new Vector3(0, 0, -1));
    return (ray.intersectObjects(view.children)[0].object as Mesh).material;
  }
  try {
    assert.equal(frontAt(0.52, -0.43), materials.porcelain);
    assert.equal(frontAt(-0.78, 0.54), materials.porcelain);
    assert.equal(frontAt(0.52, 0.54), materials.ink);
    assert.equal(frontAt(-0.62, -0.12), materials.accent);
    assert.equal(frontAt(-0.24, 0.54), materials.shell);
  } finally {
    view.children.forEach(object => (object as Mesh).geometry.dispose());
    Object.values(materials).forEach(material => material.dispose());
  }
});
