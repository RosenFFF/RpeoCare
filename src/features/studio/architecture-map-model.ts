import { architectureFileRole, type ArchitectureFileRole } from '../../shared/lib/architecture-file-role';

export const layerNames = { ui: '界面组件', api: 'API 接口', service: '业务模块', security: '安全校验', test: '测试文件', support: '工程文件' } as const;
export type MapLayer = keyof typeof layerNames;

export function byImportCount(left: { degree: number; path: string }, right: { degree: number; path: string }) {
  return right.degree - left.degree || (left.path < right.path ? -1 : Number(left.path !== right.path));
}

const groupRoles: Record<string, ArchitectureFileRole> = { '交互视图': 'ui', 'API 路由': 'entry', '业务存储': 'service', '安全护栏': 'security', '测试验证': 'test', '工程模块': 'other' };
const roleLayers: Record<ArchitectureFileRole, MapLayer> = { ui: 'ui', entry: 'api', service: 'service', security: 'security', test: 'test', other: 'support' };

export function mapLayer(path: string, group = ''): MapLayer {
  return roleLayers[Object.hasOwn(groupRoles, group) ? groupRoles[group] : architectureFileRole(path)];
}

export function mapFilesAndEdges<FileEntry extends { path: string }>(
  files: FileEntry[],
  nodes: { id: string; path?: string }[],
  edges: { from: string; to: string }[],
  selected?: string | null,
  maxNodes = 16,
) {
  const source = files.filter(file => !/\.(md|lock|json|ya?ml|toml)$/i.test(file.path));
  const candidates = source.length ? source : files;
  const paths = new Set(candidates.map(file => file.path));
  const nodePaths = new Map(nodes.map(node => [node.id, node.path || node.id]));
  const links = new Map<string, { from: string; to: string }>();
  const degree = new Map<string, number>();
  for (const edge of edges) {
    const from = nodePaths.get(edge.from) ?? edge.from, to = nodePaths.get(edge.to) ?? edge.to;
    const key = JSON.stringify([from, to]);
    if (from === to || !paths.has(from) || !paths.has(to) || links.has(key)) continue;
    links.set(key, { from, to });
    for (const path of [from, to]) degree.set(path, (degree.get(path) ?? 0) + 1);
  }
  const ranked = candidates.length > maxNodes ? [...candidates].sort((left, right) => (degree.get(right.path) ?? 0) - (degree.get(left.path) ?? 0)) : candidates;
  const sourceList = ranked.slice(0, maxNodes);
  const active = files.find(file => file.path === selected);
  if (active && !sourceList.includes(active)) sourceList.splice(Math.min(sourceList.length, maxNodes - 1), 1, active);
  const visible = new Set(sourceList.map(file => file.path));
  return { sourceList, totalCandidateCount: candidates.length, cleanEdges: [...links.values()].filter(edge => visible.has(edge.from) && visible.has(edge.to)) };
}
