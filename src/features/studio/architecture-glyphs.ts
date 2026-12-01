import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { MapLayer } from './architecture-map-model';

export function architectureMaterials() {
  const finish = (metalness: number, roughness: number, clearcoat: number) => new THREE.MeshPhysicalMaterial({ metalness, roughness, clearcoat, clearcoatRoughness: 0.32 });
  return { shell: finish(0.43, 0.37, 0.22), porcelain: finish(0.14, 0.39, 0.3), ink: finish(0.23, 0.46, 0.12), accent: finish(0.34, 0.34, 0.32) };
}

type Finishes = ReturnType<typeof architectureMaterials>;
type Finish = keyof Finishes;
type Point = [number, number];

function polygon(points: Point[]) {
  const shape = new THREE.Shape(points.map(([x, y]) => new THREE.Vector2(x, y)));
  shape.closePath();
  return shape;
}

function rounded(width: number, height: number, radius: number) {
  const shape = new THREE.Shape(), left = -width / 2, bottom = -height / 2, right = -left, top = -bottom;
  shape.moveTo(left + radius, bottom); shape.lineTo(right - radius, bottom);
  shape.quadraticCurveTo(right, bottom, right, bottom + radius); shape.lineTo(right, top - radius);
  shape.quadraticCurveTo(right, top, right - radius, top); shape.lineTo(left + radius, top);
  shape.quadraticCurveTo(left, top, left, top - radius); shape.lineTo(left, bottom + radius);
  shape.quadraticCurveTo(left, bottom, left + radius, bottom);
  return shape;
}

export function architectureGlyph(role: MapLayer, materials: Finishes) {
  const pieces = new Map<Finish, THREE.BufferGeometry[]>();
  function add(finish: Finish, geometry: THREE.BufferGeometry) {
    if (!pieces.has(finish)) pieces.set(finish, []);
    pieces.get(finish)!.push(geometry);
    return geometry;
  }
  function solid(finish: Finish, shape: THREE.Shape, depth: number, bevel: number) {
    return add(finish, new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: bevel > 0, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 3, curveSegments: 10 }));
  }
  function panel(finish: Finish, x: number, y: number, z: number, width: number, height: number, radius: number, depth = 0.025, bevel = 0.012) {
    return solid(finish, rounded(width, height, radius), depth, bevel).translate(x, y, z);
  }
  function turn(finish: Finish, profile: Point[]) {
    return add(finish, new THREE.LatheGeometry(profile.map(([radius, height]) => new THREE.Vector2(radius, height)), 48));
  }

  if (role === 'ui') {
    panel('shell', 0, 0, -0.22, 1.98, 1.46, 0.13, 0.24, 0.055);
    panel('porcelain', 0, -0.13, 0.078, 1.81, 1.01, 0.055, 0.045);
    for (const left of [-0.78, -0.61, -0.44]) panel('porcelain', left, 0.54, 0.081, 0.077, 0.077, 0.038);
    panel('ink', 0.32, 0.54, 0.081, 0.92, 0.080, 0.04);
    panel('accent', -0.62, -0.12, 0.143, 0.36, 0.80, 0.04);
    panel('shell', 0.19, 0.135, 0.143, 0.90, 0.23, 0.032);
    panel('shell', 0.08, -0.15, 0.143, 0.68, 0.057, 0.025);
    panel('shell', -0.012, -0.33, 0.143, 0.49, 0.057, 0.025);
  } else if (role === 'api') {
    const arrow = polygon([[-0.91, -0.085], [0.46, -0.085], [0.46, -0.235], [0.95, 0], [0.46, 0.235], [0.46, 0.085], [-0.91, 0.085]]);
    panel('shell', 0, 0, -0.27, 1.27, 1.10, 0.19, 0.24, 0.045);
    solid('accent', arrow, 0.22, 0.035).translate(0.05, 0.56, -0.05);
    solid('shell', arrow, 0.22, 0.035).rotateZ(Math.PI).translate(-0.05, -0.56, -0.05);
    panel('porcelain', 0, 0, 0, 1.58, 0.78, 0.15, 0.13, 0.055);
    const cap = polygon([[-0.53, -0.215], [-0.36, 0.215], [-0.25, 0.215], [-0.08, -0.215], [-0.19, -0.215], [-0.222, -0.12], [-0.391, -0.12], [-0.426, -0.215]]);
    cap.holes.push(polygon([[-0.365, -0.035], [-0.248, -0.035], [-0.306, 0.126]]));
    solid('ink', cap, 0.035, 0.005).translate(0, 0, 0.19);
    const letter = new THREE.Shape();
    letter.moveTo(-0.015, -0.215); letter.lineTo(-0.015, 0.215); letter.lineTo(0.14, 0.215);
    letter.bezierCurveTo(0.385, 0.215, 0.385, -0.076, 0.14, -0.076); letter.lineTo(0.087, -0.076); letter.lineTo(0.087, -0.215); letter.closePath();
    const bowl = new THREE.Path(); bowl.moveTo(0.087, 0.129); bowl.lineTo(0.087, 0.012); bowl.lineTo(0.14, 0.012); bowl.bezierCurveTo(0.249, 0.012, 0.249, 0.129, 0.14, 0.129); bowl.closePath(); letter.holes.push(bowl);
    solid('ink', letter, 0.035, 0.005).translate(0, 0, 0.19);
    panel('ink', 0.45, 0, 0.19, 0.097, 0.43, 0.008, 0.035, 0.005);
  } else if (role === 'service') {
    const brace = new THREE.Shape();
    brace.moveTo(-0.40, 0.76); brace.bezierCurveTo(-0.79, 0.78, -0.83, 0.65, -0.82, 0.36);
    brace.bezierCurveTo(-0.81, 0.17, -0.85, 0.10, -1.00, 0.09); brace.lineTo(-1.00, -0.09);
    brace.bezierCurveTo(-0.85, -0.10, -0.81, -0.17, -0.82, -0.36); brace.bezierCurveTo(-0.83, -0.65, -0.79, -0.78, -0.40, -0.76);
    brace.lineTo(-0.40, -0.57); brace.bezierCurveTo(-0.63, -0.59, -0.61, -0.52, -0.61, -0.34);
    brace.bezierCurveTo(-0.61, -0.16, -0.64, -0.06, -0.77, 0); brace.bezierCurveTo(-0.64, 0.06, -0.61, 0.16, -0.61, 0.34);
    brace.bezierCurveTo(-0.61, 0.52, -0.63, 0.59, -0.40, 0.57); brace.closePath();
    for (const angle of [0, Math.PI]) solid('shell', brace, 0.32, 0.034).rotateZ(angle).translate(0, 0, -0.18);
    const fn = new THREE.Shape();
    fn.moveTo(0.37, 0.56); fn.bezierCurveTo(0.04, 0.72, -0.07, 0.40, -0.10, 0.13); fn.lineTo(-0.31, 0.13); fn.lineTo(-0.34, -0.04); fn.lineTo(-0.13, -0.04);
    fn.lineTo(-0.20, -0.38); fn.quadraticCurveTo(-0.23, -0.52, -0.36, -0.45); fn.lineTo(-0.40, -0.60);
    fn.bezierCurveTo(-0.14, -0.72, -0.04, -0.53, 0.00, -0.35); fn.lineTo(0.065, -0.04); fn.lineTo(0.29, -0.04); fn.lineTo(0.32, 0.13); fn.lineTo(0.10, 0.13);
    fn.quadraticCurveTo(0.15, 0.55, 0.33, 0.41); fn.closePath();
    solid('accent', fn, 0.29, 0.026).translate(0, 0, -0.035);
  } else if (role === 'security') {
    const shield = new THREE.Shape();
    shield.moveTo(0, 0.91); shield.quadraticCurveTo(0.42, 0.64, 0.76, 0.61); shield.lineTo(0.735, 0.02);
    shield.quadraticCurveTo(0.70, -0.55, 0, -0.94); shield.quadraticCurveTo(-0.70, -0.55, -0.735, 0.02);
    shield.lineTo(-0.76, 0.61); shield.quadraticCurveTo(-0.42, 0.64, 0, 0.91);
    solid('shell', shield, 0.27, 0.05).translate(0, 0, -0.19);
    solid('porcelain', shield, 0.065, 0.035).scale(0.84, 0.84, 1).translate(0, 0, 0.109);
    const shackle = new THREE.Shape(); shackle.moveTo(-0.205, 0.02); shackle.lineTo(-0.205, 0.24);
    shackle.bezierCurveTo(-0.205, 0.54, 0.205, 0.54, 0.205, 0.24); shackle.lineTo(0.205, 0.02); shackle.lineTo(0.12, 0.02); shackle.lineTo(0.12, 0.24);
    shackle.bezierCurveTo(0.12, 0.415, -0.12, 0.415, -0.12, 0.24); shackle.lineTo(-0.12, 0.02); shackle.closePath();
    solid('ink', shackle, 0.09, 0.012).translate(0, 0, 0.21);
    panel('shell', 0, -0.105, 0.205, 0.61, 0.44, 0.072, 0.11, 0.027);
    const keyhole = new THREE.Shape(); keyhole.absarc(0, -0.06, 0.066, -Math.PI / 3, Math.PI * 4 / 3, false); keyhole.lineTo(-0.049, -0.225); keyhole.lineTo(0.049, -0.225); keyhole.closePath();
    solid('porcelain', keyhole, 0.015, 0.002).translate(0, 0, 0.348);
  } else if (role === 'test') {
    turn('accent', [[0, -0.79], [0.56, -0.79], [0.64, -0.775], [0.69, -0.71], [0.69, -0.64], [0.482, -0.22]]);
    turn('porcelain', [[0.482, -0.22], [0.235, 0.26], [0.205, 0.33], [0.205, 0.68]]);
    turn('shell', [[0.205, 0.68], [0.254, 0.697], [0.27, 0.73], [0.265, 0.775], [0.239, 0.806], [0.154, 0.806], [0.141, 0.77], [0.141, 0.43], [0, 0.43]]);
    for (const [height, radius, length] of [[-0.38, 0.562, 0.21], [-0.54, 0.642, 0.14]]) panel('porcelain', 0, height, radius - 0.018, length, 0.034, 0.014, 0.015, 0.004).rotateY(-0.22);
  } else {
    const document = new THREE.Shape(); document.moveTo(-0.61, 0.86); document.lineTo(0.21, 0.86); document.lineTo(0.67, 0.40); document.lineTo(0.67, -0.76);
    document.quadraticCurveTo(0.67, -0.86, 0.57, -0.86); document.lineTo(-0.57, -0.86); document.quadraticCurveTo(-0.67, -0.86, -0.67, -0.76); document.lineTo(-0.67, 0.79); document.quadraticCurveTo(-0.67, 0.86, -0.61, 0.86);
    solid('shell', document, 0.16, 0.036).translate(0, 0, -0.16);
    solid('porcelain', document, 0.06, 0.016).scale(0.977, 0.982, 1).translate(0, 0, 0.035);
    solid('accent', polygon([[0.21, 0.82], [0.625, 0.405], [0.215, 0.405]]), 0.052, 0.014).translate(0, 0, 0.12);
    for (const [height, width] of [[0.20, 0.47], [-0.04, 0.82], [-0.28, 0.68], [-0.52, 0.39]]) panel('shell', -0.43 + width / 2, height, 0.117, width, 0.057, 0.025, 0.014, 0.006);
  }

  const group = new THREE.Group();
  for (const [finish, geometries] of pieces) {
    const triangles = geometries.map(geometry => { geometry.deleteAttribute('uv'); return geometry.index ? geometry.toNonIndexed() : geometry; });
    group.add(new THREE.Mesh(mergeGeometries(triangles)!, materials[finish]));
    new Set([...geometries, ...triangles]).forEach(geometry => geometry.dispose());
  }
  group.rotation.set(0.13, role === 'test' ? 0.08 : -0.27, role === 'test' ? -0.055 : 0.035);
  return group;
}
