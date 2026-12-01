import { CubicBezierCurve3, Vector3 } from 'three';
import { byImportCount } from './architecture-map-model';

type FileNode = { path: string; degree: number };
type Link = { from: string; to: string };
export type PlacedFile = { path: string; position: Vector3; radius: number };

export function spaceLayout(files: FileNode[], edges: Link[], portrait: boolean): PlacedFile[] {
  if (!files.length) return [];
  const ranked = [...files].sort(byImportCount);
  const [primary, ...peers] = ranked;
  const hubRadius = !peers.length ? 1.18 : primary.degree ? 0.94 : 0.71;
  const center = { path: primary.path, position: new Vector3(0, 0.04, 0.33), radius: hubRadius };
  if (!peers.length) return [center];
  const before = new Set(edges.filter(edge => edge.to === primary.path).map(edge => edge.from));
  const after = new Set(edges.filter(edge => edge.from === primary.path).map(edge => edge.to));
  const outerCount = peers.length > 8 ? Math.min(10, Math.ceil(peers.length * 0.66)) : peers.length;
  const innerCount = peers.length - outerCount;
  const spots: Vector3[] = [];
  function ring(count: number, width: number, height: number, angle: number) {
    for (let slot = 0; slot < count; slot++) {
      const theta = angle + slot * Math.PI * 2 / count;
      const swing = 1 + 0.07 * Math.sin(theta * 3 + 0.5);
      spots.push(new Vector3(Math.cos(theta) * width * swing, Math.sin(theta) * height, 0.54 * Math.sin(theta * 2 + angle) - 0.18));
    }
  }
  const span = innerCount ? 1.39 : peers.length <= 2 ? 0.83 : 1;
  const width = (portrait ? 2.08 : 3.85) * span, height = (portrait ? 3.35 : 1.94) * span;
  if (innerCount) ring(innerCount, width * 0.52, height * 0.54, 0.5);
  ring(outerCount, width, height, outerCount === 1 ? 2.98 : 0.24);
  const flowRank = (path: string) => Number(after.has(path)) - Number(before.has(path));
  const order = (left: FileNode, right: FileNode) => Math.abs(flowRank(right.path)) - Math.abs(flowRank(left.path)) || right.degree - left.degree;
  const placed = peers.sort(order).map(file => {
    const side = flowRank(file.path);
    const score = (point: Vector3) => side * point.x + (side ? 0.2 : -0.3) * point.y - (file.degree ? 0.16 : -0.09) * point.length();
    const index = spots.reduce((best, point, next) => score(point) > score(spots[best]) ? next : best, 0);
    return { path: file.path, position: spots.splice(index, 1)[0], radius: innerCount ? 0.45 : (file.degree ? 0.62 : 0.53) };
  });
  return [center, ...placed];
}

export function streamCurve(source: PlacedFile, target: PlacedFile, others: PlacedFile[]) {
  const delta = target.position.clone().sub(source.position);
  const distance = delta.length();
  const normal = new Vector3(-delta.y, delta.x, 0).normalize();
  const bend = Math.min(distance * 0.28, 1.35);
  function candidate(side: number, gain: number) {
    const offset = normal.clone().multiplyScalar(side * bend * gain);
    const front = new Vector3(0, 0, 0.34 + 0.12 * distance);
    const start = source.position.clone().addScaledVector(delta.clone().normalize(), source.radius * 0.57);
    const end = target.position.clone().addScaledVector(delta.clone().normalize(), -target.radius * 0.57);
    start.z -= 0.36 * source.radius; end.z -= 0.36 * target.radius;
    return new CubicBezierCurve3(start, start.clone().lerp(end, 0.31).addScaledVector(offset, 1.25).add(front), start.clone().lerp(end, 0.73).addScaledVector(offset, 0.58).addScaledVector(front, 0.65), end);
  }
  const obstacles = others.filter(file => file.path !== source.path && file.path !== target.path);
  const cost = (curve: CubicBezierCurve3) => curve.getPoints(14).reduce((sum, point) => sum + obstacles.reduce((overlap, file) => overlap + Math.max(0, file.radius + 0.28 - Math.hypot(point.x - file.position.x, point.y - file.position.y)), 0), 0);
  const choices = [candidate(1, 1), candidate(-1, 1), candidate(1, 1.8), candidate(-1, 1.8)];
  return choices.map((curve, index) => ({ curve, score: cost(curve) + index * 0.012 })).sort((left, right) => left.score - right.score)[0].curve;
}
