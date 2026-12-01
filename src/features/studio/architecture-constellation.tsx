'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import {
  Crosshair,
  Layers,
  Link2,
  Maximize2,
  Minus,
  Orbit,
  Plus,
} from 'lucide-react';
import "./architecture-constellation.css";

/**
 * 架构拓扑星图中的模块节点定义。
 */
export interface ConstellationNode {
  /** 节点唯一标识 */
  id: string;
  /** 画布展示的简洁节点名称 */
  label: string;
  /** 节点语义分组（如 route / service / component / model / contract） */
  group?: string;
  /** 关联源码路径，点击节点时用于联动源码检视器 */
  path?: string;
}

/**
 * 架构拓扑星图中的有向依赖边定义。
 */
export interface ConstellationEdge {
  /** 依赖源节点 ID（调用方 / 引用方） */
  from: string;
  /** 依赖目标节点 ID（被调用方 / 被依赖方） */
  to: string;
  /** 边关系标签（如 imports / calls / renders） */
  label?: string;
}

/**
 * 交互式架构拓扑 & CodeSee 级改动爆炸半径星图属性。
 */
export interface ArchitectureConstellationProps {
  /** 拓扑节点集合 */
  nodes: ConstellationNode[];
  /** 有向依赖边集合 */
  edges: ConstellationEdge[];
  /** 语义检索命中的文件路径集合，支持精确或后缀路径匹配 */
  highlightedPaths?: string[];
  /** 当前源码检视器中激活的文件路径（默认作为爆炸半径靶心） */
  activeFilePath?: string | null;
  /** 点击关联源码路径的节点时触发 */
  onSelectPath?: (path: string) => void;
  /** 外部容器附加类名 */
  className?: string;
  /** 全景沉浸式 HUD 嵌入模式：控件作为流线型毛玻璃胶囊岛悬浮于画布上方 */
  embedded?: boolean;
  /** 顶部悬浮 HUD 右侧扩展插槽（用于内联简洁语义搜索框） */
  hudRightSlot?: ReactNode;
}

/**
 * 双布局引擎模式：
 * - `galaxy`：力导向依赖图
 * - `layered`：四层架构泳道（L1 UI ➔ L2 API ➔ L3 Service ➔ L4 Core/Security）
 */
type LayoutMode = 'galaxy' | 'layered';

/**
 * 四层架构泳道标识符。
 */
type ArchitectureLayerId = 'ui' | 'api' | 'service' | 'security';

interface PaletteTokens {
  bg: string;
  surface: string;
  surfaceSubtle: string;
  ink: string;
  muted: string;
  subtle: string;
  line: string;
  borderStrong: string;
  accent: string;
  accentStrong: string;
  accentSoft: string;
  accentTint: string;
  accentBorder: string;
  dataBlue: string;
  dataAmber: string;
  dataGreen: string;
  dataRose: string;
  dataPlum: string;
}

type PaletteColorKey = keyof Pick<
  PaletteTokens,
  'accent' | 'dataBlue' | 'dataGreen' | 'dataAmber' | 'dataRose' | 'dataPlum'
>;

interface ArchitectureLayerSpec {
  id: ArchitectureLayerId;
  index: number;
  badge: string;
  shortTitle: string;
  colorKey: PaletteColorKey;
}

interface LayoutNode {
  id: string;
  label: string;
  group: string;
  path?: string;
  /** 力导向布局世界坐标 X */
  galaxyX: number;
  /** 力导向布局世界坐标 Y */
  galaxyY: number;
  /** 四层架构泳道世界坐标 X */
  layeredX: number;
  /** 四层架构泳道世界坐标 Y */
  layeredY: number;
  /** 所属四层架构泳道 ID */
  layerId: ArchitectureLayerId;
  /** 所属四层架构泳道序号 (0~3) */
  layerIndex: number;
  radius: number;
  inDegree: number;
  outDegree: number;
  degree: number;
  colorKey: PaletteColorKey;
}

interface LayoutEdge {
  from: string;
  to: string;
  label?: string;
  isBidirectional: boolean;
  curveSign: number;
}

interface LayeredGeometry {
  laneWidth: number;
  laneHeight: number;
  laneGap: number;
  headerWidth: number;
  totalHeight: number;
  layerCounts: Record<ArchitectureLayerId, number>;
}

interface ViewportTransform {
  panX: number;
  panY: number;
  scale: number;
}

interface DragSession {
  pointerId: number;
  mode: 'node' | 'pan';
  nodeId?: string;
  startScreenX: number;
  startScreenY: number;
  lastScreenX: number;
  lastScreenY: number;
  movedDistance: number;
}

/**
 * 动态请求链路仿真中的单步节点态势定义。
 */
interface SimulationStepInfo {
  /** 1-based 步骤序号 */
  stepNumber: number;
  /** 圆圈数字角标（① ② ③ ④ ...） */
  circledBadge: string;
  /** 节点唯一 ID */
  nodeId: string;
  /** 节点展示短名 */
  nodeLabel: string;
  /** 关联源码路径 */
  nodePath?: string;
  /** 所属架构分层 ID */
  layerId: ArchitectureLayerId;
}

/**
 * 动态请求链路仿真的逐跳有向边描述。
 */
interface SimulationHopEdge {
  fromId: string;
  toId: string;
  /** 若原拓扑无直接长边而按分层代表节点合成跨层轨迹，则标记为 true */
  isSynthetic: boolean;
  curveSign: number;
}

/**
 * 自动提取出的跨层核心请求调用链仿真计划。
 */
interface SimulationPlan {
  steps: SimulationStepInfo[];
  hops: SimulationHopEdge[];
  /** nodeId -> 0-based 步骤索引 */
  nodeOrderMap: Map<string, number>;
  /** `${from}=>${to}` -> 0-based 跳边索引 */
  edgeHopMap: Map<string, number>;
}

/**
 * 爆炸半径（Blast Radius）反向传导分析结果。
 */
type BlastEdgeRole = '1hop' | '2hop' | 'downstream';

interface BlastRadiusAnalysis {
  /** 当前爆炸半径靶心节点 ID */
  targetId: string;
  /** 上游受影响节点 ID -> 最短反向跳数（1 = 直接波及，>=2 = 级联传导） */
  upstreamHopByNode: Map<string, number>;
  /** 1-Hop 直接受波及调用方数量 */
  directCount: number;
  /** 2-Hop+ 级联传导模块数量 */
  cascadeCount: number;
  /** 下游被依赖模块 ID 集合 */
  downstreamSet: Set<string>;
  /** `${from}=>${to}` -> 依赖边在爆炸半径场中的传导角色 */
  edgeRoleMap: Map<string, BlastEdgeRole>;
}

const DEFAULT_PALETTE: PaletteTokens = {
  bg: '#f4f4f0',
  surface: '#ffffff',
  surfaceSubtle: '#eceeea',
  ink: '#1c2729',
  muted: '#586668',
  subtle: '#6b7778',
  line: '#d5dad6',
  borderStrong: '#8a9693',
  accent: '#2f7074',
  accentStrong: '#205b5f',
  accentSoft: '#dce9e7',
  accentTint: '#edf3f1',
  accentBorder: '#a9c8c5',
  dataBlue: '#336bb0',
  dataAmber: '#a86818',
  dataGreen: '#2b7d62',
  dataRose: '#b4475e',
  dataPlum: '#7e5aa6',
};

/**
 * 四层标准架构泳道定义。
 */
const ARCH_LAYERS: readonly ArchitectureLayerSpec[] = [
  {
    id: 'ui',
    index: 0,
    badge: 'L1 · UI',
    shortTitle: '交互视图',
    colorKey: 'accent',
  },
  {
    id: 'api',
    index: 1,
    badge: 'L2 · API',
    shortTitle: '接口路由',
    colorKey: 'dataBlue',
  },
  {
    id: 'service',
    index: 2,
    badge: 'L3 · SVC',
    shortTitle: '核心服务',
    colorKey: 'dataGreen',
  },
  {
    id: 'security',
    index: 3,
    badge: 'L4 · CORE',
    shortTitle: '安全底座',
    colorKey: 'dataRose',
  },
] as const;

const ARCH_LAYER_MAP: Record<ArchitectureLayerId, ArchitectureLayerSpec> = {
  ui: ARCH_LAYERS[0],
  api: ARCH_LAYERS[1],
  service: ARCH_LAYERS[2],
  security: ARCH_LAYERS[3],
};

const MIN_SCALE = 0.35;
const MAX_SCALE = 2.8;
const CLICK_THRESHOLD_PX = 5;
/** 动态请求链路仿真每跳持续时长（毫秒） */
const SIM_HOP_DURATION_MS = 920;
/** 链路步骤圆圈序号角标 */
const CIRCLED_NUMERALS = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧'] as const;

/**
 * 规范化文件路径，屏蔽前导 `./`、`\` 分隔符及冗余斜杠。
 */
function normalizePath(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/**
 * 判断两个文件路径是否精确匹配或按目录后缀匹配。
 */
function isPathMatch(candidate: string | undefined, target: string | null | undefined): boolean {
  if (!candidate || !target) return false;
  const a = normalizePath(candidate);
  const b = normalizePath(target);
  if (!a || !b) return false;
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/**
 * 判断颜色是否属于深色背景（用于自适应爆炸半径高光辉度）。
 */
function isDarkColor(color: string): boolean {
  const raw = color.trim();
  if (raw.startsWith('#')) {
    let hex = raw.slice(1);
    if (hex.length === 3) {
      hex = hex
        .split('')
        .map((c) => c + c)
        .join('');
    }
    if (hex.length === 6) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return (r * 299 + g * 587 + b * 114) / 1000 < 128;
      }
    }
  }
  const rgbMatch = raw.match(
    /rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)/i,
  );
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    return (r * 299 + g * 587 + b * 114) / 1000 < 128;
  }
  return false;
}

/**
 * 将 CSS 颜色字符串与给定透明度合成为 Canvas 可解析的 rgba(...)。
 */
function withAlpha(color: string, alpha: number): string {
  const clamped = Math.max(0, Math.min(1, alpha));
  const raw = color.trim();

  if (raw.startsWith('#')) {
    let hex = raw.slice(1);
    if (hex.length === 3) {
      hex = hex
        .split('')
        .map((ch) => ch + ch)
        .join('');
    }
    if (hex.length === 6) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return `rgba(${r}, ${g}, ${b}, ${clamped})`;
      }
    }
  }

  const rgbMatch = raw.match(
    /rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)/i,
  );
  if (rgbMatch) {
    return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${clamped})`;
  }

  return raw;
}

/**
 * 从计算样式读取主题色板令牌，确保亮/暗主题及容器上下文一致。
 */
function readPaletteTokens(target: Element | null): PaletteTokens {
  if (typeof window === 'undefined' || !target) {
    return DEFAULT_PALETTE;
  }
  const styles = window.getComputedStyle(target);
  const pick = (cssVar: string, fallback: string) => {
    const val = styles.getPropertyValue(cssVar).trim();
    return val || fallback;
  };
  return {
    bg: pick('--bg', DEFAULT_PALETTE.bg),
    surface: pick('--surface', DEFAULT_PALETTE.surface),
    surfaceSubtle: pick('--surface-subtle', DEFAULT_PALETTE.surfaceSubtle),
    ink: pick('--ink', DEFAULT_PALETTE.ink),
    muted: pick('--muted', DEFAULT_PALETTE.muted),
    subtle: pick('--subtle', DEFAULT_PALETTE.subtle),
    line: pick('--line', DEFAULT_PALETTE.line),
    borderStrong: pick('--border-strong', DEFAULT_PALETTE.borderStrong),
    accent: pick('--accent', DEFAULT_PALETTE.accent),
    accentStrong: pick('--accent-strong', DEFAULT_PALETTE.accentStrong),
    accentSoft: pick('--accent-soft', DEFAULT_PALETTE.accentSoft),
    accentTint: pick('--accent-tint', DEFAULT_PALETTE.accentTint),
    accentBorder: pick('--accent-border', DEFAULT_PALETTE.accentBorder),
    dataBlue: pick('--data-blue', DEFAULT_PALETTE.dataBlue),
    dataAmber: pick('--data-amber', DEFAULT_PALETTE.dataAmber),
    dataGreen: pick('--data-green', DEFAULT_PALETTE.dataGreen),
    dataRose: pick('--data-rose', DEFAULT_PALETTE.dataRose),
    dataPlum: pick('--data-plum', DEFAULT_PALETTE.dataPlum),
  };
}

/**
 * 计算以指定靶心节点为原点的改动爆炸半径（反向调用链 BFS + 直接下游集合）。
 */
function computeBlastRadius(
  targetId: string | null,
  edges: LayoutEdge[],
): BlastRadiusAnalysis | null {
  if (!targetId) return null;

  const reverseAdj = new Map<string, string[]>();
  const downstreamSet = new Set<string>();

  for (const edge of edges) {
    if (!edge.from || !edge.to || edge.from === edge.to) continue;
    let callers = reverseAdj.get(edge.to);
    if (!callers) {
      callers = [];
      reverseAdj.set(edge.to, callers);
    }
    callers.push(edge.from);

    if (edge.from === targetId) {
      downstreamSet.add(edge.to);
    }
  }

  const upstreamHopByNode = new Map<string, number>();
  const queue: Array<{ id: string; hop: number }> = [{ id: targetId, hop: 0 }];
  let head = 0;

  while (head < queue.length) {
    const curr = queue[head];
    head += 1;
    const callers = reverseAdj.get(curr.id);
    if (!callers) continue;
    for (const callerId of callers) {
      if (callerId === targetId || upstreamHopByNode.has(callerId)) continue;
      const nextHop = curr.hop + 1;
      upstreamHopByNode.set(callerId, nextHop);
      queue.push({ id: callerId, hop: nextHop });
    }
  }

  let directCount = 0;
  let cascadeCount = 0;
  for (const hop of upstreamHopByNode.values()) {
    if (hop === 1) directCount += 1;
    else if (hop >= 2) cascadeCount += 1;
  }

  const edgeRoleMap = new Map<string, BlastEdgeRole>();
  for (const edge of edges) {
    const key = `${edge.from}=>${edge.to}`;
    if (edge.to === targetId && upstreamHopByNode.get(edge.from) === 1) {
      edgeRoleMap.set(key, '1hop');
    } else if (
      edge.from !== targetId &&
      upstreamHopByNode.has(edge.from) &&
      upstreamHopByNode.has(edge.to)
    ) {
      edgeRoleMap.set(key, '2hop');
    } else if (edge.from === targetId && downstreamSet.has(edge.to)) {
      edgeRoleMap.set(key, 'downstream');
    }
  }

  return {
    targetId,
    upstreamHopByNode,
    directCount,
    cascadeCount,
    downstreamSet,
    edgeRoleMap,
  };
}

/**
 * 根据节点的 group 与 path 语义推断所属的四层架构泳道（UI / API / Service / Security）。
 */
function resolveArchitectureLayer(node: ConstellationNode): ArchitectureLayerId {
  const g = (node.group ?? '').trim().toLowerCase();
  const p = `${node.path ?? ''} ${node.label ?? ''}`.trim().toLowerCase();

  if (
    g.includes('视图') ||
    g.includes('组件') ||
    g === 'ui' ||
    g.includes('component') ||
    g.includes('view') ||
    g.includes('widget')
  ) {
    return 'ui';
  }
  if (
    g.includes('路由') ||
    g.includes('接口') ||
    g.includes('api') ||
    g.includes('route') ||
    g.includes('entry') ||
    g.includes('controller') ||
    g.includes('handler')
  ) {
    return 'api';
  }
  if (
    g.includes('服务') ||
    g.includes('存储') ||
    g.includes('业务') ||
    g.includes('service') ||
    g.includes('store') ||
    g.includes('model') ||
    g.includes('db') ||
    g.includes('cache')
  ) {
    return 'service';
  }
  if (
    g.includes('安全') ||
    g.includes('护栏') ||
    g.includes('测试') ||
    g.includes('验证') ||
    g.includes('配置') ||
    g.includes('契约') ||
    g.includes('工程') ||
    g.includes('security') ||
    g.includes('guard') ||
    g.includes('auth') ||
    g.includes('test') ||
    g.includes('spec') ||
    g.includes('contract') ||
    g.includes('schema') ||
    g.includes('config')
  ) {
    return 'security';
  }

  if (
    p.includes('security') ||
    p.includes('guard') ||
    p.includes('auth') ||
    p.includes('sanitize') ||
    p.includes('audit') ||
    p.includes('test') ||
    p.includes('spec') ||
    p.includes('contract') ||
    p.includes('schema') ||
    p.includes('config') ||
    p.includes('types')
  ) {
    return 'security';
  }
  if (
    p.includes('/api/') ||
    p.includes('route.') ||
    p.includes('router') ||
    p.includes('controller') ||
    p.includes('endpoint') ||
    p.includes('handler') ||
    p.endsWith('main.py')
  ) {
    return 'api';
  }
  if (
    p.includes('service') ||
    p.includes('store') ||
    p.includes('cache') ||
    p.includes('db') ||
    p.includes('database') ||
    p.includes('model') ||
    p.includes('repo') ||
    p.includes('worker') ||
    p.includes('engine')
  ) {
    return 'service';
  }
  if (
    p.includes('component') ||
    p.includes('view') ||
    p.includes('studio') ||
    p.includes('widget') ||
    p.includes('panel') ||
    p.endsWith('.tsx') ||
    p.endsWith('.jsx') ||
    p.endsWith('.css')
  ) {
    return 'ui';
  }

  return 'service';
}

/**
 * 为模块分组名称映射稳定且克制的色板键。
 */
function resolveGroupColorKey(group: string, layerId: ArchitectureLayerId): PaletteColorKey {
  const g = group.toLowerCase();
  if (g.includes('视图') || g.includes('组件') || g === 'ui' || g.includes('component')) {
    return 'accent';
  }
  if (
    g.includes('路由') ||
    g.includes('接口') ||
    g.includes('route') ||
    g.includes('api') ||
    g.includes('controller') ||
    g.includes('page')
  ) {
    return 'dataBlue';
  }
  if (
    g.includes('服务') ||
    g.includes('存储') ||
    g.includes('业务') ||
    g.includes('service') ||
    g.includes('store') ||
    g.includes('model') ||
    g.includes('db')
  ) {
    return 'dataGreen';
  }
  if (
    g.includes('契约') ||
    g.includes('配置') ||
    g.includes('工程') ||
    g.includes('contract') ||
    g.includes('type') ||
    g.includes('config') ||
    g.includes('schema')
  ) {
    return 'dataAmber';
  }
  if (g.includes('测试') || g.includes('验证') || g.includes('test') || g.includes('spec')) {
    return 'dataPlum';
  }
  if (
    g.includes('安全') ||
    g.includes('护栏') ||
    g.includes('security') ||
    g.includes('guard') ||
    g.includes('doc') ||
    g.includes('script') ||
    g.includes('worker')
  ) {
    return 'dataRose';
  }
  if (!g || g === 'core' || g === 'module') {
    return ARCH_LAYER_MAP[layerId].colorKey;
  }

  const keys: PaletteColorKey[] = [
    'accent',
    'dataBlue',
    'dataGreen',
    'dataAmber',
    'dataPlum',
    'dataRose',
  ];
  let hash = 0;
  for (let i = 0; i < g.length; i += 1) {
    hash = (hash * 31 + g.charCodeAt(i)) >>> 0;
  }
  return keys[hash % keys.length];
}

/**
 * 基于节点度中心性计算力导向依赖图与四层架构泳道的布局坐标。
 */
function buildDeterministicLayout(
  rawNodes: ConstellationNode[],
  rawEdges: ConstellationEdge[],
): {
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  neighborMap: Map<string, Set<string>>;
  layeredGeometry: LayeredGeometry;
  maxInDegree: number;
  maxOutDegree: number;
  galaxyOuterRadius: number;
  signature: string;
} {
  const dedupedNodes: ConstellationNode[] = [];
  const seenIds = new Set<string>();
  for (const node of rawNodes) {
    if (!node.id || seenIds.has(node.id)) continue;
    seenIds.add(node.id);
    dedupedNodes.push(node);
  }

  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  const neighborMap = new Map<string, Set<string>>();
  for (const node of dedupedNodes) {
    inDegree.set(node.id, 0);
    outDegree.set(node.id, 0);
    neighborMap.set(node.id, new Set());
  }

  const edgePairSet = new Set<string>();
  const validEdges: ConstellationEdge[] = [];
  for (const edge of rawEdges) {
    if (!edge.from || !edge.to || edge.from === edge.to) continue;
    if (!seenIds.has(edge.from) || !seenIds.has(edge.to)) continue;
    validEdges.push(edge);
    edgePairSet.add(`${edge.from}=>${edge.to}`);
    outDegree.set(edge.from, (outDegree.get(edge.from) ?? 0) + 1);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
    neighborMap.get(edge.from)?.add(edge.to);
    neighborMap.get(edge.to)?.add(edge.from);
  }

  const count = dedupedNodes.length;
  const GOLDEN_ANGLE = 2.399963229728653;
  const baseScaleRadius = Math.max(205, Math.sqrt(Math.max(1, count)) * 102);

  let maxInDegree = 1;
  let maxOutDegree = 1;

  const layoutNodes: LayoutNode[] = dedupedNodes.map((node, index) => {
    const inDeg = inDegree.get(node.id) ?? 0;
    const outDeg = outDegree.get(node.id) ?? 0;
    const deg = inDeg + outDeg;
    if (inDeg > maxInDegree) maxInDegree = inDeg;
    if (outDeg > maxOutDegree) maxOutDegree = outDeg;

    const layerId = resolveArchitectureLayer(node);
    const layerSpec = ARCH_LAYER_MAP[layerId];
    const group = node.group?.trim() || layerSpec.shortTitle;

    let gx: number;
    let gy: number;
    if (count === 1) {
      gx = 0;
      gy = 0;
    } else if (count === 2) {
      gx = index === 0 ? -130 : 130;
      gy = 0;
    } else {
      const hubFactor = 1 / (1 + deg * 0.36);
      const tierBias = (outDeg - inDeg) * 12;
      const radial = Math.max(46, baseScaleRadius * (0.32 + 0.68 * hubFactor) + tierBias);
      const angle = index * GOLDEN_ANGLE + (inDeg - outDeg) * 0.14;
      gx = Math.cos(angle) * radial;
      gy = Math.sin(angle) * radial;
    }

    return {
      id: node.id,
      label: node.label,
      group,
      path: node.path,
      galaxyX: gx,
      galaxyY: gy,
      layeredX: 0,
      layeredY: 0,
      layerId,
      layerIndex: layerSpec.index,
      radius: Math.min(15, 9 + Math.sqrt(deg) * 1.6),
      inDegree: inDeg,
      outDegree: outDeg,
      degree: deg,
      colorKey: resolveGroupColorKey(group, layerId),
    };
  });

  const nodeById = new Map(layoutNodes.map((item) => [item.id, item]));

  // 1. 计算力导向布局，为节点标签预留间距
  if (count > 2) {
    const idealEdgeLength = Math.min(232, Math.max(142, 128 + count * 2.5));
    const repulsionStrength = idealEdgeLength * idealEdgeLength * 1.2;
    const vx = new Float64Array(count);
    const vy = new Float64Array(count);
    const fx = new Float64Array(count);
    const fy = new Float64Array(count);

    const STEPS = 128;
    for (let step = 0; step < STEPS; step += 1) {
      fx.fill(0);
      fy.fill(0);

      for (let i = 0; i < count; i += 1) {
        const a = layoutNodes[i];
        for (let j = i + 1; j < count; j += 1) {
          const b = layoutNodes[j];
          let dx = a.galaxyX - b.galaxyX;
          let dy = a.galaxyY - b.galaxyY;
          let distSq = dx * dx + dy * dy;
          if (distSq < 1) {
            dx = (i - j) * 0.37 || 0.5;
            dy = ((i + j) % 3) * 0.29 || 0.5;
            distSq = dx * dx + dy * dy;
          }
          const dist = Math.sqrt(distSq);
          const force = repulsionStrength / distSq;
          const rx = (dx / dist) * force;
          const ry = (dy / dist) * force;
          fx[i] += rx;
          fy[i] += ry;
          fx[j] -= rx;
          fy[j] -= ry;
        }
      }

      const indexMap = new Map(layoutNodes.map((n, idx) => [n.id, idx]));
      for (const edge of validEdges) {
        const iA = indexMap.get(edge.from);
        const iB = indexMap.get(edge.to);
        if (iA === undefined || iB === undefined) continue;
        const a = layoutNodes[iA];
        const b = layoutNodes[iB];
        const dx = b.galaxyX - a.galaxyX;
        const dy = b.galaxyY - a.galaxyY;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const springForce = (dist - idealEdgeLength) * 0.082;
        const sx = (dx / dist) * springForce;
        const sy = (dy / dist) * springForce;
        fx[iA] += sx;
        fy[iA] += sy;
        fx[iB] -= sx;
        fy[iB] -= sy;
      }

      const groupSum = new Map<string, { sx: number; sy: number; count: number }>();
      for (let i = 0; i < count; i += 1) {
        const n = layoutNodes[i];
        const acc = groupSum.get(n.group);
        if (acc) {
          acc.sx += n.galaxyX;
          acc.sy += n.galaxyY;
          acc.count += 1;
        } else {
          groupSum.set(n.group, { sx: n.galaxyX, sy: n.galaxyY, count: 1 });
        }
      }

      for (let i = 0; i < count; i += 1) {
        const n = layoutNodes[i];
        const cluster = groupSum.get(n.group);
        if (cluster && cluster.count > 1) {
          const cx = cluster.sx / cluster.count;
          const cy = cluster.sy / cluster.count;
          fx[i] += (cx - n.galaxyX) * 0.014;
          fy[i] += (cy - n.galaxyY) * 0.014;
        }
        const gravity = 0.02 + Math.min(0.032, n.degree * 0.004);
        fx[i] -= n.galaxyX * gravity;
        fy[i] -= n.galaxyY * gravity;
      }

      const cooling = 1 - (step / STEPS) * 0.88;
      const maxStep = 22 * cooling + 0.6;
      for (let i = 0; i < count; i += 1) {
        vx[i] = (vx[i] + fx[i] * 0.16) * 0.78;
        vy[i] = (vy[i] + fy[i] * 0.16) * 0.78;
        const speed = Math.hypot(vx[i], vy[i]);
        if (speed > maxStep) {
          vx[i] = (vx[i] / speed) * maxStep;
          vy[i] = (vy[i] / speed) * maxStep;
        }
        layoutNodes[i].galaxyX += vx[i];
        layoutNodes[i].galaxyY += vy[i];
      }
    }

    let meanX = 0;
    let meanY = 0;
    for (const n of layoutNodes) {
      meanX += n.galaxyX;
      meanY += n.galaxyY;
    }
    meanX /= count;
    meanY /= count;
    for (const n of layoutNodes) {
      n.galaxyX -= meanX;
      n.galaxyY -= meanY;
    }
  }

  let galaxyOuterRadius = 185;
  for (const n of layoutNodes) {
    const r = Math.hypot(n.galaxyX, n.galaxyY) + n.radius + 22;
    if (r > galaxyOuterRadius) galaxyOuterRadius = r;
  }

  // 2. 四层架构泳道（Layered Architecture View）紧凑侧铭牌 + 舒展节点间距
  const nodesByLayer: Record<ArchitectureLayerId, LayoutNode[]> = {
    ui: [],
    api: [],
    service: [],
    security: [],
  };
  for (const n of layoutNodes) {
    nodesByLayer[n.layerId].push(n);
  }

  for (const layerSpec of ARCH_LAYERS) {
    nodesByLayer[layerSpec.id].sort((a, b) => {
      const flowDiff = b.outDegree - b.inDegree - (a.outDegree - a.inDegree);
      if (flowDiff !== 0) return flowDiff;
      return b.degree - a.degree;
    });
  }

  const maxLayerNodes = Math.max(
    1,
    nodesByLayer.ui.length,
    nodesByLayer.api.length,
    nodesByLayer.service.length,
    nodesByLayer.security.length,
  );

  const headerWidth = 132;
  const laneWidth = Math.max(
    650,
    Math.min(1180, headerWidth + Math.max(3, Math.min(maxLayerNodes, 8)) * 140 + 98),
  );
  const laneHeight = maxLayerNodes > 6 ? 116 : 104;
  const laneGap = 24;
  const totalHeight = ARCH_LAYERS.length * laneHeight + (ARCH_LAYERS.length - 1) * laneGap;
  const laneLeft = -laneWidth / 2;
  const nodeZoneLeft = laneLeft + headerWidth + 58;
  const nodeZoneRight = laneLeft + laneWidth - 58;
  const nodeZoneSpan = Math.max(180, nodeZoneRight - nodeZoneLeft);

  for (const layerSpec of ARCH_LAYERS) {
    const bucket = nodesByLayer[layerSpec.id];
    const laneTop = -totalHeight / 2 + layerSpec.index * (laneHeight + laneGap);
    const laneCenterY = laneTop + laneHeight / 2;
    const m = bucket.length;

    if (m === 1) {
      bucket[0].layeredX = (nodeZoneLeft + nodeZoneRight) / 2;
      bucket[0].layeredY = laneCenterY - 2;
    } else if (m > 1) {
      for (let i = 0; i < m; i += 1) {
        const ratio = i / (m - 1);
        bucket[i].layeredX = nodeZoneLeft + ratio * nodeZoneSpan;
        const staggerY = m >= 3 ? (i % 2 === 0 ? -10 : 8) : -2;
        bucket[i].layeredY = laneCenterY + staggerY;
      }
    }
  }

  const layeredGeometry: LayeredGeometry = {
    laneWidth,
    laneHeight,
    laneGap,
    headerWidth,
    totalHeight,
    layerCounts: {
      ui: nodesByLayer.ui.length,
      api: nodesByLayer.api.length,
      service: nodesByLayer.service.length,
      security: nodesByLayer.security.length,
    },
  };

  const layoutEdges: LayoutEdge[] = validEdges
    .filter((edge) => nodeById.has(edge.from) && nodeById.has(edge.to))
    .map((edge, idx) => {
      const reverseExists = edgePairSet.has(`${edge.to}=>${edge.from}`);
      const defaultSign = idx % 2 === 0 ? 0.24 : -0.24;
      return {
        from: edge.from,
        to: edge.to,
        label: edge.label,
        isBidirectional: reverseExists,
        curveSign: reverseExists ? 1 : defaultSign,
      };
    });

  const signature = `${dedupedNodes.map((n) => n.id).join('|')}::${validEdges
    .map((e) => `${e.from}->${e.to}`)
    .join('|')}`;

  return {
    nodes: layoutNodes,
    edges: layoutEdges,
    neighborMap,
    layeredGeometry,
    maxInDegree,
    maxOutDegree,
    galaxyOuterRadius,
    signature,
  };
}

/**
 * 计算自适应画布视角的平移和缩放，预留顶部流线型胶囊岛与底部工具条安全净空。
 */
function computeFitTransform(
  nodes: LayoutNode[],
  width: number,
  height: number,
  layoutMode: LayoutMode,
  layeredGeometry: LayeredGeometry,
  pinnedOverrides: Map<string, { x: number; y: number }>,
  embedded: boolean,
): ViewportTransform {
  if (nodes.length === 0 || width <= 0 || height <= 0) {
    return { panX: width / 2, panY: height / 2, scale: 1 };
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  if (layoutMode === 'layered') {
    minX = -layeredGeometry.laneWidth / 2 - 18;
    maxX = layeredGeometry.laneWidth / 2 + 18;
    minY = -layeredGeometry.totalHeight / 2 - 22;
    maxY = layeredGeometry.totalHeight / 2 + 22;
  }

  for (const node of nodes) {
    const fallback =
      layoutMode === 'layered'
        ? { x: node.layeredX, y: node.layeredY }
        : { x: node.galaxyX, y: node.galaxyY };
    const pos = pinnedOverrides.get(node.id) ?? fallback;
    minX = Math.min(minX, pos.x - node.radius - 52);
    maxX = Math.max(maxX, pos.x + node.radius + 52);
    minY = Math.min(minY, pos.y - node.radius - 44);
    maxY = Math.max(maxY, pos.y + node.radius + 44);
  }

  const spanX = Math.max(120, maxX - minX);
  const spanY = Math.max(120, maxY - minY);
  const padX = Math.min(46, width * 0.068);
  const padTop = embedded && width > 820 ? 68 : 34;
  const padBottom = 52;
  const availW = Math.max(80, width - padX * 2);
  const availH = Math.max(80, height - padTop - padBottom);

  const rawScale = Math.min(availW / spanX, availH / spanY, 1.32);
  const scale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, rawScale));
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const safeCenterScreenY = padTop + availH / 2;

  return {
    panX: width / 2 - centerX * scale,
    panY: safeCenterScreenY - centerY * scale,
    scale,
  };
}

/**
 * 绘制圆角矩形路径。
 */
function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/**
 * 计算二次贝塞尔曲线在 t ∈ [0, 1] 上的坐标与切线单位向量。
 */
function sampleQuadraticBezier(
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  t: number,
): { x: number; y: number; tx: number; ty: number } {
  const u = 1 - t;
  const x = u * u * x0 + 2 * u * t * cx + t * t * x1;
  const y = u * u * y0 + 2 * u * t * cy + t * t * y1;
  const dx = 2 * u * (cx - x0) + 2 * t * (x1 - cx);
  const dy = 2 * u * (cy - y0) + 2 * t * (y1 - cy);
  const len = Math.max(0.0001, Math.hypot(dx, dy));
  return { x, y, tx: dx / len, ty: dy / len };
}

/**
 * 三次平滑缓动函数，驱动逐跳信标球的加速出发与柔和着陆。
 */
function easeInOutCubic(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return clamped < 0.5
    ? 4 * clamped * clamped * clamped
    : 1 - Math.pow(-2 * clamped + 2, 3) / 2;
}

/**
 * 评估候选调用链的跨层代表性得分。
 */
function scoreCandidateChain(chain: LayoutNode[]): number {
  if (chain.length < 2) return -Infinity;

  let score = 0;
  const uniqueLayers = new Set<number>();

  const first = chain[0];
  const last = chain[chain.length - 1];
  if (first.layerId === 'ui') score += 36;
  else if (first.layerId === 'api') score += 26;
  else score += 6;

  if (first.inDegree === 0) score += 10;

  if (last.layerId === 'security') score += 30;
  else if (last.layerId === 'service') score += 22;
  else score += 4;

  for (let i = 0; i < chain.length; i += 1) {
    uniqueLayers.add(chain[i].layerIndex);
    if (chain[i].path) score += 4;
    if (i > 0) {
      const prev = chain[i - 1];
      const curr = chain[i];
      if (prev.layerIndex < curr.layerIndex) {
        score += 36;
      } else if (prev.layerIndex === curr.layerIndex) {
        score += 12;
      } else {
        score -= 20;
      }
    }
  }

  score += uniqueLayers.size * 26;
  if (chain.length === 4 || chain.length === 5) score += 28;
  else if (chain.length === 3) score += 18;

  return score;
}

/**
 * 从当前拓扑节点与有向边中自动提取最具代表性的跨层请求调用链。
 */
function buildSimulationPlan(nodes: LayoutNode[], edges: LayoutEdge[]): SimulationPlan {
  if (nodes.length === 0) {
    return {
      steps: [],
      hops: [],
      nodeOrderMap: new Map(),
      edgeHopMap: new Map(),
    };
  }

  if (nodes.length === 1) {
    const only = nodes[0];
    return {
      steps: [
        {
          stepNumber: 1,
          circledBadge: CIRCLED_NUMERALS[0],
          nodeId: only.id,
          nodeLabel: only.label,
          nodePath: only.path,
          layerId: only.layerId,
        },
      ],
      hops: [],
      nodeOrderMap: new Map([[only.id, 0]]),
      edgeHopMap: new Map(),
    };
  }

  const nodeMap = new Map<string, LayoutNode>(nodes.map((n) => [n.id, n]));
  const directEdgeMap = new Map<string, LayoutEdge>();
  const adjacency = new Map<string, LayoutNode[]>();

  for (const n of nodes) {
    adjacency.set(n.id, []);
  }
  for (const edge of edges) {
    const fromNode = nodeMap.get(edge.from);
    const toNode = nodeMap.get(edge.to);
    if (!fromNode || !toNode || fromNode.id === toNode.id) continue;
    const key = `${edge.from}=>${edge.to}`;
    if (!directEdgeMap.has(key)) {
      directEdgeMap.set(key, edge);
      adjacency.get(edge.from)?.push(toNode);
    }
  }

  for (const [fromId, list] of adjacency.entries()) {
    const fromNode = nodeMap.get(fromId);
    if (!fromNode) continue;
    list.sort((a, b) => {
      const aForward =
        a.layerIndex > fromNode.layerIndex ? 2 : a.layerIndex === fromNode.layerIndex ? 1 : 0;
      const bForward =
        b.layerIndex > fromNode.layerIndex ? 2 : b.layerIndex === fromNode.layerIndex ? 1 : 0;
      if (bForward !== aForward) return bForward - aForward;
      return b.degree - a.degree;
    });
  }

  const candidateStarts = [...nodes].sort((a, b) => {
    if (a.layerIndex !== b.layerIndex) return a.layerIndex - b.layerIndex;
    return b.outDegree - a.outDegree;
  });

  const MAX_CHAIN_NODES = 5;
  let bestRealChain: LayoutNode[] = [];
  let bestRealScore = -Infinity;
  let visitedStates = 0;
  const STATE_BUDGET = 1600;

  const dfs = (chain: LayoutNode[], inChain: Set<string>) => {
    if (visitedStates > STATE_BUDGET) return;
    visitedStates += 1;

    if (chain.length >= 2) {
      const s = scoreCandidateChain(chain);
      if (s > bestRealScore) {
        bestRealScore = s;
        bestRealChain = [...chain];
      }
    }
    if (chain.length >= MAX_CHAIN_NODES) return;

    const tail = chain[chain.length - 1];
    const neighbors = adjacency.get(tail.id) ?? [];
    for (const next of neighbors) {
      if (inChain.has(next.id)) continue;
      inChain.add(next.id);
      chain.push(next);
      dfs(chain, inChain);
      chain.pop();
      inChain.delete(next.id);
      if (visitedStates > STATE_BUDGET) break;
    }
  };

  for (const startNode of candidateStarts) {
    if ((adjacency.get(startNode.id)?.length ?? 0) === 0) continue;
    dfs([startNode], new Set([startNode.id]));
    if (visitedStates > STATE_BUDGET) break;
  }

  let chosenChain: LayoutNode[];
  if (bestRealChain.length >= 3 || (nodes.length === 2 && bestRealChain.length === 2)) {
    chosenChain = bestRealChain;
  } else {
    const picked: LayoutNode[] = [];
    const pickedIds = new Set<string>();
    const sortRep = (a: LayoutNode, b: LayoutNode) => {
      const aHasPath = a.path ? 1 : 0;
      const bHasPath = b.path ? 1 : 0;
      if (bHasPath !== aHasPath) return bHasPath - aHasPath;
      return b.degree - a.degree;
    };

    for (const layerSpec of ARCH_LAYERS) {
      const candidates = nodes.filter((n) => n.layerId === layerSpec.id).sort(sortRep);
      if (candidates.length > 0) {
        picked.push(candidates[0]);
        pickedIds.add(candidates[0].id);
      }
    }

    const targetCount = Math.min(4, nodes.length);
    if (picked.length < targetCount) {
      const rest = nodes
        .filter((n) => !pickedIds.has(n.id))
        .sort((a, b) =>
          a.layerIndex !== b.layerIndex ? a.layerIndex - b.layerIndex : sortRep(a, b),
        );
      for (const extra of rest) {
        if (picked.length >= targetCount) break;
        picked.push(extra);
        pickedIds.add(extra.id);
      }
    }

    picked.sort((a, b) => a.layerIndex - b.layerIndex);
    chosenChain = picked.slice(0, 5);
  }

  const steps: SimulationStepInfo[] = [];
  const hops: SimulationHopEdge[] = [];
  const nodeOrderMap = new Map<string, number>();
  const edgeHopMap = new Map<string, number>();

  for (let i = 0; i < chosenChain.length; i += 1) {
    const curr = chosenChain[i];
    steps.push({
      stepNumber: i + 1,
      circledBadge: CIRCLED_NUMERALS[i] ?? `(${i + 1})`,
      nodeId: curr.id,
      nodeLabel: curr.label,
      nodePath: curr.path,
      layerId: curr.layerId,
    });
    nodeOrderMap.set(curr.id, i);

    if (i > 0) {
      const prev = chosenChain[i - 1];
      const key = `${prev.id}=>${curr.id}`;
      const existingEdge = directEdgeMap.get(key);
      const hopIdx = i - 1;
      hops.push({
        fromId: prev.id,
        toId: curr.id,
        isSynthetic: !existingEdge,
        curveSign: existingEdge ? existingEdge.curveSign : 0.22,
      });
      if (existingEdge) {
        edgeHopMap.set(key, hopIdx);
      }
    }
  }

  return { steps, hops, nodeOrderMap, edgeHopMap };
}

/**
 * 交互式架构依赖图，支持布局切换、调用影响面分析、请求流模拟与搜索结果高亮。
 */
export function ArchitectureConstellation({
  nodes,
  edges,
  highlightedPaths = [],
  activeFilePath = null,
  onSelectPath,
  className,
  embedded = false,
  hudRightSlot,
}: ArchitectureConstellationProps): JSX.Element {
  const titleId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const paletteRef = useRef<PaletteTokens>(DEFAULT_PALETTE);
  const viewportRef = useRef<ViewportTransform>({ panX: 0, panY: 0, scale: 1 });
  const stageSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
  const pinnedCoordsRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const hoveredNodeIdRef = useRef<string | null>(null);
  const dragSessionRef = useRef<DragSession | null>(null);
  const lastSignatureRef = useRef<string>('');
  const reducedMotionRef = useRef<boolean>(false);
  const isVisibleRef = useRef<boolean>(true);
  const pulsePhaseRef = useRef<number>(0);

  const [layoutMode, setLayoutMode] = useState<LayoutMode>('galaxy');
  const [zoomPercent, setZoomPercent] = useState<number>(100);
  const [selectedJumpId, setSelectedJumpId] = useState<string>('');
  /** 用户点击空白处时可暂时收起当前路径的压暗遮罩以纵览全图；切换模块时自动恢复爆炸半径高亮 */
  const [mutedBlastForPath, setMutedBlastForPath] = useState<string | null>(null);
  const [cursorStyle, setCursorStyle] = useState<'grab' | 'grabbing' | 'pointer'>('grab');
  const [isCanvasVisible, setIsCanvasVisible] = useState<boolean>(true);
  const [renderTick, setRenderTick] = useState<number>(0);

  const [isSimulating, setIsSimulating] = useState<boolean>(false);
  const [simActiveStepIdx, setSimActiveStepIdx] = useState<number>(0);
  const [simSyncSource, setSimSyncSource] = useState<boolean>(false);
  const [isReducedMotion, setIsReducedMotion] = useState<boolean>(false);

  const isSimulatingRef = useRef<boolean>(false);
  const simElapsedMsRef = useRef<number>(0);
  const lastReportedStepRef = useRef<number>(0);
  const simSyncSourceRef = useRef<boolean>(false);
  const onSelectPathRef = useRef(onSelectPath);

  useEffect(() => {
    onSelectPathRef.current = onSelectPath;
  }, [onSelectPath]);

  useEffect(() => {
    isSimulatingRef.current = isSimulating;
  }, [isSimulating]);

  useEffect(() => {
    simSyncSourceRef.current = simSyncSource;
  }, [simSyncSource]);

  const layout = useMemo(() => buildDeterministicLayout(nodes, edges), [nodes, edges]);

  const simulationPlan = useMemo(
    () => buildSimulationPlan(layout.nodes, layout.edges),
    [layout.edges, layout.nodes],
  );

  const highlightedSet = useMemo(() => {
    const set = new Set<string>();
    for (const node of layout.nodes) {
      if (node.path && highlightedPaths.some((p) => isPathMatch(node.path, p))) {
        set.add(node.id);
      } else if (highlightedPaths.some((p) => isPathMatch(node.id, p))) {
        set.add(node.id);
      }
    }
    return set;
  }, [layout.nodes, highlightedPaths]);

  const activeNodeId = useMemo(() => {
    if (!activeFilePath) return null;
    const found =
      layout.nodes.find((node) => isPathMatch(node.path, activeFilePath)) ??
      layout.nodes.find((node) => isPathMatch(node.id, activeFilePath));
    return found?.id ?? null;
  }, [layout.nodes, activeFilePath]);

  const isBlastMuted = Boolean(activeFilePath && mutedBlastForPath === activeFilePath);
  const staticBlastAnchorId = selectedJumpId || (!isBlastMuted ? activeNodeId : null);

  // 为左下角图例预计算当前激活节点的爆炸半径统计
  const activeBlastSummary = useMemo(
    () => computeBlastRadius(staticBlastAnchorId, layout.edges),
    [layout.edges, staticBlastAnchorId],
  );

  const groupLegend = useMemo(() => {
    if (layoutMode === 'layered') {
      return ARCH_LAYERS.map(
        (layer) => [layer.shortTitle, layer.colorKey] as [string, PaletteColorKey],
      );
    }
    const seen = new Map<string, PaletteColorKey>();
    for (const node of layout.nodes) {
      if (!seen.has(node.group)) {
        seen.set(node.group, node.colorKey);
      }
    }
    return Array.from(seen.entries()).slice(0, 4);
  }, [layout.nodes, layoutMode]);

  const requestRedraw = useCallback(() => {
    setRenderTick((t) => (t + 1) % 1_000_000);
  }, []);

  const getNodeWorldPos = useCallback(
    (node: LayoutNode): { x: number; y: number } => {
      const pinned = pinnedCoordsRef.current.get(node.id);
      if (pinned) return pinned;
      return layoutMode === 'layered'
        ? { x: node.layeredX, y: node.layeredY }
        : { x: node.galaxyX, y: node.galaxyY };
    },
    [layoutMode],
  );

  const screenToWorld = useCallback((sx: number, sy: number): { x: number; y: number } => {
    const vp = viewportRef.current;
    return {
      x: (sx - vp.panX) / vp.scale,
      y: (sy - vp.panY) / vp.scale,
    };
  }, []);

  const hitTestNode = useCallback(
    (screenX: number, screenY: number): LayoutNode | null => {
      const world = screenToWorld(screenX, screenY);
      const hitPadding = 8.5 / Math.max(0.5, viewportRef.current.scale);
      for (let i = layout.nodes.length - 1; i >= 0; i -= 1) {
        const node = layout.nodes[i];
        const pos = getNodeWorldPos(node);
        const dist = Math.hypot(world.x - pos.x, world.y - pos.y);
        if (dist <= node.radius + hitPadding) {
          return node;
        }
      }
      return null;
    },
    [getNodeWorldPos, layout.nodes, screenToWorld],
  );

  const zoomAtPoint = useCallback(
    (nextScaleRaw: number, anchorScreenX?: number, anchorScreenY?: number) => {
      const { width, height } = stageSizeRef.current;
      const ax = anchorScreenX ?? width / 2;
      const ay = anchorScreenY ?? height / 2;
      const prev = viewportRef.current;
      const nextScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, nextScaleRaw));
      if (Math.abs(nextScale - prev.scale) < 0.0001) return;

      const worldX = (ax - prev.panX) / prev.scale;
      const worldY = (ay - prev.panY) / prev.scale;
      viewportRef.current = {
        panX: ax - worldX * nextScale,
        panY: ay - worldY * nextScale,
        scale: nextScale,
      };
      setZoomPercent(Math.round(nextScale * 100));
      requestRedraw();
    },
    [requestRedraw],
  );

  const handleResetView = useCallback(() => {
    pinnedCoordsRef.current.clear();
    const { width, height } = stageSizeRef.current;
    const fitted = computeFitTransform(
      layout.nodes,
      width,
      height,
      layoutMode,
      layout.layeredGeometry,
      pinnedCoordsRef.current,
      embedded,
    );
    viewportRef.current = fitted;
    setZoomPercent(Math.round(fitted.scale * 100));
    setSelectedJumpId('');
    setMutedBlastForPath(null);
    requestRedraw();
  }, [embedded, layout.layeredGeometry, layout.nodes, layoutMode, requestRedraw]);

  const handleSwitchLayoutMode = useCallback(
    (nextMode: LayoutMode) => {
      if (nextMode === layoutMode) return;
      pinnedCoordsRef.current.clear();
      setLayoutMode(nextMode);
      const { width, height } = stageSizeRef.current;
      if (width > 0 && height > 0) {
        const fitted = computeFitTransform(
          layout.nodes,
          width,
          height,
          nextMode,
          layout.layeredGeometry,
          pinnedCoordsRef.current,
          embedded,
        );
        viewportRef.current = fitted;
        setZoomPercent(Math.round(fitted.scale * 100));
      }
      requestRedraw();
    },
    [embedded, layout.layeredGeometry, layout.nodes, layoutMode, requestRedraw],
  );

  const handleToggleSimulation = useCallback(() => {
    if (isSimulatingRef.current) {
      isSimulatingRef.current = false;
      setIsSimulating(false);
      requestRedraw();
      return;
    }
    if (simulationPlan.steps.length === 0) return;

    simElapsedMsRef.current = 0;
    lastReportedStepRef.current = 0;
    isSimulatingRef.current = true;
    setSimActiveStepIdx(0);
    setSelectedJumpId('');
    setIsSimulating(true);

    const { width, height } = stageSizeRef.current;
    if (width > 0 && height > 0) {
      const fitted = computeFitTransform(
        layout.nodes,
        width,
        height,
        layoutMode,
        layout.layeredGeometry,
        pinnedCoordsRef.current,
        embedded,
      );
      viewportRef.current = fitted;
      setZoomPercent(Math.round(fitted.scale * 100));
    }

    const firstPath = simulationPlan.steps[0]?.nodePath;
    if (simSyncSourceRef.current && firstPath) {
      onSelectPathRef.current?.(firstPath);
    }
    requestRedraw();
  }, [
    embedded,
    layout.layeredGeometry,
    layout.nodes,
    layoutMode,
    requestRedraw,
    simulationPlan.steps,
  ]);

  const handleJumpSimulationStep = useCallback(
    (stepIndex: number) => {
      const clamped = Math.max(0, Math.min(simulationPlan.steps.length - 1, stepIndex));
      simElapsedMsRef.current = clamped * SIM_HOP_DURATION_MS;
      lastReportedStepRef.current = clamped;
      setSimActiveStepIdx(clamped);
      const targetStep = simulationPlan.steps[clamped];
      if (targetStep?.nodePath) {
        onSelectPath?.(targetStep.nodePath);
      }
      requestRedraw();
    },
    [onSelectPath, requestRedraw, simulationPlan.steps],
  );

  /**
   * 核心 Canvas 2D 绘制流水线：
   * 纵深氛围光场 + 引力星轨/四层泳道 + 爆炸半径双色传导边 + 呼吸聚焦靶心 + 1-Hop/2-Hop 悬浮微标 + 语义声呐涟漪。
   */
  const drawScene = useCallback(
    (pulseProgress: number) => {
      const canvas = canvasRef.current;
      const stage = stageRef.current;
      if (!canvas || !stage) return;

      const { width, height } = stageSizeRef.current;
      if (width <= 0 || height <= 0) return;

      const dpr =
        typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2.5) : 1;
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const palette = paletteRef.current;
      const vp = viewportRef.current;
      const darkTheme = isDarkColor(palette.bg);

      // 爆炸半径高对比语义配色（兼顾亮色宣纸底与暗色深空底）
      const blastAmber = darkTheme ? '#f59e0b' : '#d97706';
      const blastCyan = darkTheme ? '#38bdf8' : '#0284c7';
      const blastEmerald = darkTheme ? '#34d399' : '#059669';
      const sonarViolet = darkTheme ? '#a78bfa' : '#7c3aed';
      const sonarCyan = darkTheme ? '#22d3ee' : '#0891b2';

      const hoveredId = hoveredNodeIdRef.current;
      const simActive = isSimulatingRef.current && simulationPlan.steps.length > 0;
      const simStaticMode = simActive && reducedMotionRef.current;
      const simStepCount = simulationPlan.steps.length;
      const simCycleMs = Math.max(SIM_HOP_DURATION_MS, simStepCount * SIM_HOP_DURATION_MS);
      const simCycleTime = simActive ? simElapsedMsRef.current % simCycleMs : 0;
      const simStageIdx = simActive
        ? Math.min(simStepCount - 1, Math.floor(simCycleTime / SIM_HOP_DURATION_MS))
        : -1;
      const simStageLocalT = simActive
        ? (simCycleTime - simStageIdx * SIM_HOP_DURATION_MS) / SIM_HOP_DURATION_MS
        : 0;
      const currentSimStep =
        simActive && !simStaticMode ? (simulationPlan.steps[simStageIdx] ?? null) : null;

      // 模拟停止时，显示悬停节点或当前文件的调用影响面
      const blastAnchorId = !simActive ? (hoveredId ?? staticBlastAnchorId) : null;
      const blastAnalysis = blastAnchorId
        ? blastAnchorId === activeBlastSummary?.targetId
          ? activeBlastSummary
          : computeBlastRadius(blastAnchorId, layout.edges)
        : null;
      const hasBlastField = Boolean(blastAnalysis);

      const nodePosMap = new Map<string, { x: number; y: number }>();
      for (const n of layout.nodes) {
        nodePosMap.set(n.id, getNodeWorldPos(n));
      }
      const nodeMap = new Map(layout.nodes.map((n) => [n.id, n]));
      const focusNode = blastAnchorId ? nodeMap.get(blastAnchorId) : undefined;
      const effectiveFocusLayerId = currentSimStep?.layerId ?? focusNode?.layerId;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // 1. 画布纵深基底、环境星云光场与精密微点阵
      ctx.fillStyle = palette.bg;
      ctx.fillRect(0, 0, width, height);

      const ambientRadius = Math.max(width, height) * 0.62;
      const ambientGrad = ctx.createRadialGradient(
        width * 0.5,
        height * 0.48,
        0,
        width * 0.5,
        height * 0.48,
        ambientRadius,
      );
      ambientGrad.addColorStop(0, withAlpha(palette.accent, darkTheme ? 0.11 : 0.065));
      ambientGrad.addColorStop(0.55, withAlpha(blastCyan, darkTheme ? 0.045 : 0.025));
      ambientGrad.addColorStop(1, withAlpha(palette.bg, 0));
      ctx.fillStyle = ambientGrad;
      ctx.fillRect(0, 0, width, height);

      const gridStepWorld = 48;
      const gridStepScreen = gridStepWorld * vp.scale;
      if (gridStepScreen >= 14) {
        const originX = ((vp.panX % gridStepScreen) + gridStepScreen) % gridStepScreen;
        const originY = ((vp.panY % gridStepScreen) + gridStepScreen) % gridStepScreen;
        ctx.fillStyle = withAlpha(palette.borderStrong, darkTheme ? 0.2 : 0.22);
        for (let gx = originX; gx < width; gx += gridStepScreen) {
          for (let gy = originY; gy < height; gy += gridStepScreen) {
            ctx.fillRect(Math.round(gx) - 0.5, Math.round(gy) - 0.5, 1.2, 1.2);
          }
        }
      }

      if (layout.nodes.length === 0) {
        ctx.restore();
        return;
      }

      // 进入拓扑世界坐标系
      ctx.save();
      ctx.translate(vp.panX, vp.panY);
      ctx.scale(vp.scale, vp.scale);

      const monoFont = 'ui-monospace, "SFMono-Regular", Consolas, monospace';
      const sansFont =
        'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif';

      // 若存在爆炸半径靶心，在靶心底层铺设大范围温暖纵深聚光晕
      if (blastAnalysis) {
        const targetPos = nodePosMap.get(blastAnalysis.targetId);
        if (targetPos) {
          const haloR = 128 / Math.sqrt(vp.scale);
          const targetHalo = ctx.createRadialGradient(
            targetPos.x,
            targetPos.y,
            4,
            targetPos.x,
            targetPos.y,
            haloR,
          );
          targetHalo.addColorStop(0, withAlpha(blastAmber, darkTheme ? 0.2 : 0.14));
          targetHalo.addColorStop(0.45, withAlpha(palette.accent, darkTheme ? 0.09 : 0.06));
          targetHalo.addColorStop(1, withAlpha(palette.bg, 0));
          ctx.fillStyle = targetHalo;
          ctx.beginPath();
          ctx.arc(targetPos.x, targetPos.y, haloR, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // 2A. 力导向布局的同心参考线和角度刻度
      if (layoutMode === 'galaxy') {
        const outerR = layout.galaxyOuterRadius;
        const ringRatios = [0.34, 0.66, 0.96];
        ctx.save();
        for (let rIdx = 0; rIdx < ringRatios.length; rIdx += 1) {
          const ringR = outerR * ringRatios[rIdx];
          ctx.strokeStyle = withAlpha(
            rIdx === 0 ? palette.accentBorder : palette.line,
            rIdx === 0 ? 0.48 : 0.36,
          );
          ctx.lineWidth = 1 / Math.sqrt(vp.scale);
          ctx.setLineDash([4 / Math.sqrt(vp.scale), 6 / Math.sqrt(vp.scale)]);
          ctx.beginPath();
          ctx.arc(0, 0, ringR, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.setLineDash([]);

        ctx.strokeStyle = withAlpha(palette.line, 0.34);
        ctx.lineWidth = 1 / Math.sqrt(vp.scale);
        ctx.beginPath();
        ctx.moveTo(-outerR * 1.04, 0);
        ctx.lineTo(outerR * 1.04, 0);
        ctx.moveTo(0, -outerR * 1.04);
        ctx.lineTo(0, outerR * 1.04);
        ctx.stroke();
        ctx.restore();
      }

      // 2B. 四层架构泳道模式：通透建筑感泳道卡片
      if (layoutMode === 'layered') {
        const { laneWidth, laneHeight, laneGap, headerWidth, totalHeight, layerCounts } =
          layout.layeredGeometry;
        const laneLeft = -laneWidth / 2;

        for (let idx = 0; idx < ARCH_LAYERS.length; idx += 1) {
          const layerSpec = ARCH_LAYERS[idx];
          const laneTop = -totalHeight / 2 + idx * (laneHeight + laneGap);
          const layerColor = palette[layerSpec.colorKey];
          const isFocusLayer = effectiveFocusLayerId === layerSpec.id;
          const countInLayer = layerCounts[layerSpec.id] ?? 0;

          ctx.save();

          ctx.fillStyle = isFocusLayer
            ? withAlpha(layerColor, darkTheme ? 0.09 : 0.06)
            : withAlpha(palette.surface, darkTheme ? 0.62 : 0.74);
          ctx.strokeStyle = isFocusLayer
            ? withAlpha(layerColor, 0.65)
            : withAlpha(palette.line, 0.8);
          ctx.lineWidth = (isFocusLayer ? 1.5 : 1) / Math.sqrt(vp.scale);
          traceRoundedRect(ctx, laneLeft, laneTop, laneWidth, laneHeight, 13);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = withAlpha(layerColor, isFocusLayer ? 0.12 : 0.05);
          traceRoundedRect(ctx, laneLeft + 1, laneTop + 1, headerWidth - 1, laneHeight - 2, 12);
          ctx.fill();

          ctx.fillStyle = layerColor;
          traceRoundedRect(ctx, laneLeft + 3, laneTop + 14, 3.8, laneHeight - 28, 2);
          ctx.fill();

          ctx.strokeStyle = withAlpha(palette.line, 0.72);
          ctx.lineWidth = 1 / Math.sqrt(vp.scale);
          ctx.beginPath();
          ctx.moveTo(laneLeft + headerWidth, laneTop + 10);
          ctx.lineTo(laneLeft + headerWidth, laneTop + laneHeight - 10);
          ctx.stroke();

          const badgeX = laneLeft + 15;
          const badgeY = laneTop + laneHeight / 2 - 19;
          const badgeW = 66;
          const badgeH = 17;
          ctx.fillStyle = withAlpha(layerColor, 0.16);
          ctx.strokeStyle = withAlpha(layerColor, 0.42);
          traceRoundedRect(ctx, badgeX, badgeY, badgeW, badgeH, 4.5);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = layerColor;
          ctx.font = `650 9.5px ${monoFont}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(layerSpec.badge, badgeX + badgeW / 2, badgeY + badgeH / 2 + 0.5);

          ctx.fillStyle = palette.muted;
          ctx.font = `600 10px ${monoFont}`;
          ctx.textAlign = 'right';
          ctx.fillText(
            `${countInLayer}`,
            laneLeft + headerWidth - 12,
            badgeY + badgeH / 2 + 0.5,
          );

          ctx.fillStyle = palette.ink;
          ctx.font = `650 12.5px ${sansFont}`;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'top';
          ctx.fillText(layerSpec.shortTitle, badgeX, badgeY + 24);

          if (countInLayer === 0) {
            const emptyLeft = laneLeft + headerWidth + 48;
            const emptyRight = laneLeft + laneWidth - 48;
            const cy = laneTop + laneHeight / 2;
            ctx.strokeStyle = withAlpha(palette.line, 0.65);
            ctx.setLineDash([5 / Math.sqrt(vp.scale), 5 / Math.sqrt(vp.scale)]);
            ctx.beginPath();
            ctx.moveTo(emptyLeft, cy);
            ctx.lineTo(emptyRight, cy);
            ctx.stroke();
            ctx.setLineDash([]);
          }

          if (idx < ARCH_LAYERS.length - 1) {
            const arrowX = laneLeft + headerWidth / 2;
            const arrowTop = laneTop + laneHeight + 3;
            const arrowBottom = laneTop + laneHeight + laneGap - 3;
            ctx.strokeStyle = withAlpha(palette.borderStrong, 0.5);
            ctx.lineWidth = 1.2 / Math.sqrt(vp.scale);
            ctx.beginPath();
            ctx.moveTo(arrowX, arrowTop);
            ctx.lineTo(arrowX, arrowBottom);
            ctx.stroke();

            ctx.fillStyle = withAlpha(palette.borderStrong, 0.65);
            ctx.beginPath();
            ctx.moveTo(arrowX, arrowBottom + 1);
            ctx.lineTo(arrowX - 3.5, arrowBottom - 4);
            ctx.lineTo(arrowX + 3.5, arrowBottom - 4);
            ctx.closePath();
            ctx.fill();
          }

          ctx.restore();
        }
      }

      // 3. 按权重排序绘制依赖边（让 1-Hop 琥珀脉冲线与 2-Hop 电光蓝传导虚线始终浮在最上层）
      const orderedEdgeIndices = layout.edges.map((_, i) => i);
      if (blastAnalysis) {
        const rankRole = (role: BlastEdgeRole | undefined): number => {
          if (role === '1hop') return 3;
          if (role === '2hop') return 2;
          if (role === 'downstream') return 1;
          return 0;
        };
        orderedEdgeIndices.sort((ia, ib) => {
          const ea = layout.edges[ia];
          const eb = layout.edges[ib];
          const ra = rankRole(blastAnalysis.edgeRoleMap.get(`${ea.from}=>${ea.to}`));
          const rb = rankRole(blastAnalysis.edgeRoleMap.get(`${eb.from}=>${eb.to}`));
          return ra - rb;
        });
      }

      for (const edgeIdx of orderedEdgeIndices) {
        const edge = layout.edges[edgeIdx];
        const fromNode = nodeMap.get(edge.from);
        const toNode = nodeMap.get(edge.to);
        const pFrom = nodePosMap.get(edge.from);
        const pTo = nodePosMap.get(edge.to);
        if (!fromNode || !toNode || !pFrom || !pTo) continue;

        const dx = pTo.x - pFrom.x;
        const dy = pTo.y - pFrom.y;
        const dist = Math.hypot(dx, dy);
        if (dist < 2) continue;

        const ux = dx / dist;
        const uy = dy / dist;
        const nx = -uy;
        const ny = ux;
        const curveOffset =
          Math.min(42, dist * (edge.isBidirectional ? 0.16 : 0.085)) * edge.curveSign;
        const cx = (pFrom.x + pTo.x) / 2 + nx * curveOffset;
        const cy = (pFrom.y + pTo.y) / 2 + ny * curveOffset;

        const edgeKey = `${edge.from}=>${edge.to}`;
        const blastRole = blastAnalysis?.edgeRoleMap.get(edgeKey);
        const isRagEdge = highlightedSet.has(edge.from) && highlightedSet.has(edge.to);
        const simHopIdx = simActive ? simulationPlan.edgeHopMap.get(edgeKey) : undefined;
        const isSimChainEdge = simHopIdx !== undefined;

        let edgeAlpha = 0.56;
        if (simActive) {
          if (isSimChainEdge) {
            edgeAlpha = simStaticMode || simHopIdx <= simStageIdx ? 0.96 : 0.54;
          } else {
            edgeAlpha = 0.14;
          }
        } else if (hasBlastField) {
          if (blastRole === '1hop') edgeAlpha = 0.98;
          else if (blastRole === '2hop') edgeAlpha = 0.92;
          else if (blastRole === 'downstream') edgeAlpha = 0.88;
          else if (isRagEdge) edgeAlpha = 0.86;
          else edgeAlpha = 0.14;
        }

        const startPad = fromNode.radius + 5.5;
        const endPad = toNode.radius + 7;
        const startT = Math.min(0.45, startPad / dist);
        const endT = Math.max(0.55, 1 - endPad / dist);
        const startPt = sampleQuadraticBezier(pFrom.x, pFrom.y, cx, cy, pTo.x, pTo.y, startT);
        const endPt = sampleQuadraticBezier(pFrom.x, pFrom.y, cx, cy, pTo.x, pTo.y, endT);

        const strokeColor = isSimChainEdge
          ? palette.accentStrong
          : blastRole === '1hop'
            ? blastAmber
            : blastRole === '2hop'
              ? blastCyan
              : blastRole === 'downstream'
                ? blastEmerald
                : isRagEdge
                  ? sonarCyan
                  : palette.borderStrong;

        ctx.save();

        // 为直接引用关系添加底色
        if (!simActive && blastRole === '1hop') {
          ctx.strokeStyle = withAlpha(blastAmber, darkTheme ? 0.26 : 0.18);
          ctx.lineWidth = 6.2 / Math.sqrt(vp.scale);
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(startPt.x, startPt.y);
          ctx.quadraticCurveTo(cx, cy, endPt.x, endPt.y);
          ctx.stroke();
        }

        // 2-Hop+ 级联传导虚线 或 仿真待触发跳虚线
        if (!simActive && blastRole === '2hop') {
          ctx.setLineDash([6.5 / Math.sqrt(vp.scale), 4.5 / Math.sqrt(vp.scale)]);
          if (!reducedMotionRef.current) {
            ctx.lineDashOffset = -pulseProgress * 32 / Math.sqrt(vp.scale);
          }
        } else if (isSimChainEdge && !simStaticMode && simHopIdx > simStageIdx) {
          ctx.setLineDash([5 / Math.sqrt(vp.scale), 4 / Math.sqrt(vp.scale)]);
        }

        ctx.strokeStyle = withAlpha(strokeColor, edgeAlpha);
        ctx.lineWidth =
          (isSimChainEdge
            ? 2.4
            : blastRole === '1hop'
              ? 2.5
              : blastRole === '2hop'
                ? 2.05
                : blastRole === 'downstream'
                  ? 1.9
                  : isRagEdge
                    ? 1.8
                    : 1.1) / Math.sqrt(vp.scale);
        ctx.beginPath();
        ctx.moveTo(startPt.x, startPt.y);
        ctx.quadraticCurveTo(cx, cy, endPt.x, endPt.y);
        ctx.stroke();
        ctx.setLineDash([]);

        // 精密流线三角箭头
        const arrowLen =
          (isSimChainEdge
            ? 8.8
            : blastRole === '1hop'
              ? 8.8
              : blastRole === '2hop' || blastRole === 'downstream'
                ? 7.8
                : 5.6) / Math.sqrt(vp.scale);
        const arrowWidth = arrowLen * 0.48;
        const angle = Math.atan2(endPt.ty, endPt.tx);
        ctx.fillStyle = withAlpha(strokeColor, edgeAlpha);
        ctx.beginPath();
        ctx.moveTo(endPt.x, endPt.y);
        ctx.lineTo(
          endPt.x - arrowLen * Math.cos(angle) + arrowWidth * Math.sin(angle),
          endPt.y - arrowLen * Math.sin(angle) - arrowWidth * Math.cos(angle),
        );
        ctx.lineTo(
          endPt.x - arrowLen * Math.cos(angle) - arrowWidth * Math.sin(angle),
          endPt.y - arrowLen * Math.sin(angle) + arrowWidth * Math.cos(angle),
        );
        ctx.closePath();
        ctx.fill();

        // 动态脉冲光点（遵循 prefers-reduced-motion）
        const shouldDrawParticles =
          !reducedMotionRef.current &&
          !simActive &&
          (blastRole !== undefined || isRagEdge || !hasBlastField);

        if (shouldDrawParticles) {
          const particleCount = blastRole === '1hop' ? 2 : 1;
          const particleColor =
            blastRole === '1hop'
              ? blastAmber
              : blastRole === '2hop'
                ? blastCyan
                : blastRole === 'downstream'
                  ? blastEmerald
                  : isRagEdge
                    ? sonarCyan
                    : palette.accent;
          const particleAlpha = blastRole ? 0.98 : isRagEdge ? 0.92 : 0.65;
          const coreRadius =
            (blastRole === '1hop'
              ? 3.2
              : blastRole === '2hop' || blastRole === 'downstream'
                ? 2.5
                : 1.75) / Math.sqrt(vp.scale);
          const spanT = Math.max(0.12, endT - startT);

          for (let pIdx = 0; pIdx < particleCount; pIdx += 1) {
            const speedMul = blastRole === '1hop' ? 1.35 : 1;
            const phaseOffset = (edgeIdx * 0.19 + pIdx * 0.5) % 1;
            const localProgress = (pulseProgress * speedMul + phaseOffset) % 1;
            const t = startT + localProgress * spanT;
            const tailT = Math.max(startT, t - (blastRole === '1hop' ? 0.14 : 0.08));

            const pulsePt = sampleQuadraticBezier(pFrom.x, pFrom.y, cx, cy, pTo.x, pTo.y, t);
            const tailPt = sampleQuadraticBezier(pFrom.x, pFrom.y, cx, cy, pTo.x, pTo.y, tailT);

            const grad = ctx.createLinearGradient(tailPt.x, tailPt.y, pulsePt.x, pulsePt.y);
            grad.addColorStop(0, withAlpha(particleColor, 0));
            grad.addColorStop(1, withAlpha(particleColor, particleAlpha * 0.94));
            ctx.strokeStyle = grad;
            ctx.lineWidth = (blastRole === '1hop' ? 3.0 : 2.0) / Math.sqrt(vp.scale);
            ctx.beginPath();
            ctx.moveTo(tailPt.x, tailPt.y);
            ctx.lineTo(pulsePt.x, pulsePt.y);
            ctx.stroke();

            if (blastRole || isRagEdge) {
              ctx.fillStyle = withAlpha(particleColor, particleAlpha * 0.28);
              ctx.beginPath();
              ctx.arc(pulsePt.x, pulsePt.y, coreRadius * 2.35, 0, Math.PI * 2);
              ctx.fill();
            }

            ctx.fillStyle = withAlpha(particleColor, particleAlpha);
            ctx.beginPath();
            ctx.arc(pulsePt.x, pulsePt.y, coreRadius, 0, Math.PI * 2);
            ctx.fill();
          }
        }

        ctx.restore();
      }

      // 3.5 动态请求流仿真：跨层合成引导边 & 高能彗星尾迹脉冲信标
      if (simActive) {
        for (let hIdx = 0; hIdx < simulationPlan.hops.length; hIdx += 1) {
          const hop = simulationPlan.hops[hIdx];
          const fromNode = nodeMap.get(hop.fromId);
          const toNode = nodeMap.get(hop.toId);
          const pFrom = nodePosMap.get(hop.fromId);
          const pTo = nodePosMap.get(hop.toId);
          if (!fromNode || !toNode || !pFrom || !pTo) continue;

          const dx = pTo.x - pFrom.x;
          const dy = pTo.y - pFrom.y;
          const dist = Math.hypot(dx, dy);
          if (dist < 2) continue;

          const ux = dx / dist;
          const uy = dy / dist;
          const nx = -uy;
          const ny = ux;
          const curveOffset = Math.min(40, dist * 0.085) * hop.curveSign;
          const cx = (pFrom.x + pTo.x) / 2 + nx * curveOffset;
          const cy = (pFrom.y + pTo.y) / 2 + ny * curveOffset;

          const startPad = fromNode.radius + 5.5;
          const endPad = toNode.radius + 7;
          const startT = Math.min(0.45, startPad / dist);
          const endT = Math.max(0.55, 1 - endPad / dist);
          const startPt = sampleQuadraticBezier(pFrom.x, pFrom.y, cx, cy, pTo.x, pTo.y, startT);
          const endPt = sampleQuadraticBezier(pFrom.x, pFrom.y, cx, cy, pTo.x, pTo.y, endT);

          if (hop.isSynthetic) {
            ctx.save();
            const synAlpha = simStaticMode || hIdx <= simStageIdx ? 0.92 : 0.52;
            ctx.strokeStyle = withAlpha(palette.accentStrong, synAlpha);
            ctx.lineWidth = 2.2 / Math.sqrt(vp.scale);
            ctx.setLineDash([6 / Math.sqrt(vp.scale), 4 / Math.sqrt(vp.scale)]);
            ctx.beginPath();
            ctx.moveTo(startPt.x, startPt.y);
            ctx.quadraticCurveTo(cx, cy, endPt.x, endPt.y);
            ctx.stroke();
            ctx.setLineDash([]);

            const arrowLen = 8.4 / Math.sqrt(vp.scale);
            const arrowWidth = arrowLen * 0.48;
            const angle = Math.atan2(endPt.ty, endPt.tx);
            ctx.fillStyle = withAlpha(palette.accentStrong, synAlpha);
            ctx.beginPath();
            ctx.moveTo(endPt.x, endPt.y);
            ctx.lineTo(
              endPt.x - arrowLen * Math.cos(angle) + arrowWidth * Math.sin(angle),
              endPt.y - arrowLen * Math.sin(angle) - arrowWidth * Math.cos(angle),
            );
            ctx.lineTo(
              endPt.x - arrowLen * Math.cos(angle) - arrowWidth * Math.sin(angle),
              endPt.y - arrowLen * Math.sin(angle) + arrowWidth * Math.cos(angle),
            );
            ctx.closePath();
            ctx.fill();
            ctx.restore();
          }

          if (!simStaticMode && hIdx === simStageIdx) {
            const launchThreshold = 0.16;
            const flightU =
              simStageLocalT < launchThreshold
                ? 0
                : easeInOutCubic((simStageLocalT - launchThreshold) / (1 - launchThreshold));
            const curT = startT + flightU * (endT - startT);
            const trailStartT = Math.max(startT, curT - 0.25);
            const beaconPt = sampleQuadraticBezier(pFrom.x, pFrom.y, cx, cy, pTo.x, pTo.y, curT);
            const trailStartPt = sampleQuadraticBezier(
              pFrom.x,
              pFrom.y,
              cx,
              cy,
              pTo.x,
              pTo.y,
              trailStartT,
            );

            ctx.save();
            if (curT > trailStartT + 0.005) {
              const grad = ctx.createLinearGradient(
                trailStartPt.x,
                trailStartPt.y,
                beaconPt.x,
                beaconPt.y,
              );
              grad.addColorStop(0, withAlpha(palette.accent, 0));
              grad.addColorStop(0.55, withAlpha(blastCyan, 0.65));
              grad.addColorStop(1, withAlpha(palette.accentStrong, 0.98));

              ctx.strokeStyle = grad;
              ctx.lineWidth = 3.8 / Math.sqrt(vp.scale);
              ctx.lineCap = 'round';
              ctx.beginPath();
              const SEGMENTS = 8;
              for (let s = 0; s <= SEGMENTS; s += 1) {
                const st = trailStartT + (s / SEGMENTS) * (curT - trailStartT);
                const pt = sampleQuadraticBezier(pFrom.x, pFrom.y, cx, cy, pTo.x, pTo.y, st);
                if (s === 0) ctx.moveTo(pt.x, pt.y);
                else ctx.lineTo(pt.x, pt.y);
              }
              ctx.stroke();
            }

            const glowR = 11.5 / Math.sqrt(vp.scale);
            const coreR = 5.4 / Math.sqrt(vp.scale);
            const innerR = 2.6 / Math.sqrt(vp.scale);

            ctx.fillStyle = withAlpha(palette.accent, 0.28);
            ctx.beginPath();
            ctx.arc(beaconPt.x, beaconPt.y, glowR, 0, Math.PI * 2);
            ctx.fill();

            ctx.fillStyle = palette.accentStrong;
            ctx.beginPath();
            ctx.arc(beaconPt.x, beaconPt.y, coreR, 0, Math.PI * 2);
            ctx.fill();

            ctx.fillStyle = '#ffffff';
            ctx.beginPath();
            ctx.arc(beaconPt.x, beaconPt.y, innerR, 0, Math.PI * 2);
            ctx.fill();

            ctx.restore();
          }
        }
      }

      // 4. 绘制拓扑节点、双环呼吸靶心、语义声呐波与 1-Hop/2-Hop 精致悬浮微标
      for (const node of layout.nodes) {
        const pos = nodePosMap.get(node.id);
        if (!pos) continue;

        const isHovered = hoveredId === node.id;
        const isSelected = selectedJumpId === node.id;
        const isActive = activeNodeId === node.id;
        const isRagHit = highlightedSet.has(node.id);

        const isBlastTarget = blastAnalysis?.targetId === node.id;
        const blastHop = blastAnalysis?.upstreamHopByNode.get(node.id);
        const isDirectCaller = blastHop === 1;
        const isCascadeCaller = typeof blastHop === 'number' && blastHop >= 2;
        const isDownstreamCallee = Boolean(blastAnalysis?.downstreamSet.has(node.id));
        const isInBlastZone =
          isBlastTarget || isDirectCaller || isCascadeCaller || isDownstreamCallee;

        const simStepOrder = simActive ? simulationPlan.nodeOrderMap.get(node.id) : undefined;
        const isSimChainNode = simStepOrder !== undefined;
        const isCurrentSimHit = simActive && !simStaticMode && simStepOrder === simStageIdx;

        // 非波及模块保持适度可读对比度（0.54），既凸显靶心主次，又杜绝灰雾看不清文字
        let nodeAlpha = 1;
        if (simActive) {
          nodeAlpha = isSimChainNode ? 1 : 0.42;
        } else if (hasBlastField) {
          nodeAlpha = isInBlastZone || isRagHit || isHovered ? 1 : 0.54;
        }
        const groupColor = palette[node.colorKey];

        ctx.save();
        ctx.globalAlpha = nodeAlpha;

        // 4A. 语义搜索匹配节点：绽放紫/青双色声呐光波（Sonar Waves）
        if (isRagHit) {
          ctx.save();
          if (!reducedMotionRef.current) {
            const sonarSpan = 22 / Math.sqrt(vp.scale);
            const w1 = (pulseProgress * 1.4) % 1;
            const w2 = (pulseProgress * 1.4 + 0.5) % 1;

            ctx.strokeStyle = withAlpha(sonarCyan, (1 - w1) * 0.82);
            ctx.lineWidth = 2.0 / Math.sqrt(vp.scale);
            ctx.beginPath();
            ctx.arc(
              pos.x,
              pos.y,
              node.radius + 5 / Math.sqrt(vp.scale) + w1 * sonarSpan,
              0,
              Math.PI * 2,
            );
            ctx.stroke();

            ctx.strokeStyle = withAlpha(sonarViolet, (1 - w2) * 0.72);
            ctx.lineWidth = 1.6 / Math.sqrt(vp.scale);
            ctx.beginPath();
            ctx.arc(
              pos.x,
              pos.y,
              node.radius + 5 / Math.sqrt(vp.scale) + w2 * sonarSpan,
              0,
              Math.PI * 2,
            );
            ctx.stroke();
          } else {
            ctx.strokeStyle = sonarViolet;
            ctx.lineWidth = 2.0 / Math.sqrt(vp.scale);
            ctx.setLineDash([4.5 / Math.sqrt(vp.scale), 3.2 / Math.sqrt(vp.scale)]);
            ctx.beginPath();
            ctx.arc(pos.x, pos.y, node.radius + 9.5 / Math.sqrt(vp.scale), 0, Math.PI * 2);
            ctx.stroke();
            ctx.setLineDash([]);
          }
          ctx.restore();
        }

        // 4B. 仿真当前跳命中节点：双层脉冲声呐波纹
        if (isCurrentSimHit) {
          const waveSpan = 24 / Math.sqrt(vp.scale);
          const wave1 = simStageLocalT;
          const wave2 = (simStageLocalT + 0.48) % 1;

          ctx.strokeStyle = withAlpha(palette.accentStrong, (1 - wave1) * 0.85);
          ctx.lineWidth = 2.2 / Math.sqrt(vp.scale);
          ctx.beginPath();
          ctx.arc(
            pos.x,
            pos.y,
            node.radius + 5 / Math.sqrt(vp.scale) + wave1 * waveSpan,
            0,
            Math.PI * 2,
          );
          ctx.stroke();

          ctx.strokeStyle = withAlpha(blastCyan, (1 - wave2) * 0.68);
          ctx.lineWidth = 1.6 / Math.sqrt(vp.scale);
          ctx.beginPath();
          ctx.arc(
            pos.x,
            pos.y,
            node.radius + 5 / Math.sqrt(vp.scale) + wave2 * waveSpan,
            0,
            Math.PI * 2,
          );
          ctx.stroke();
        }

        // 4C. 靶心节点（Focused Target）：发光底座 + 醒目双环呼吸聚焦框
        if (isBlastTarget && !simActive) {
          const breath = reducedMotionRef.current
            ? 0.5
            : 0.5 + 0.5 * Math.sin(pulseProgress * Math.PI * 4);
          const baseGlowR = node.radius + (16 + breath * 5) / Math.sqrt(vp.scale);
          const glowGrad = ctx.createRadialGradient(
            pos.x,
            pos.y,
            node.radius * 0.4,
            pos.x,
            pos.y,
            baseGlowR,
          );
          glowGrad.addColorStop(0, withAlpha(palette.accentStrong, 0.36));
          glowGrad.addColorStop(0.6, withAlpha(blastAmber, 0.16));
          glowGrad.addColorStop(1, withAlpha(palette.accent, 0));
          ctx.fillStyle = glowGrad;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, baseGlowR, 0, Math.PI * 2);
          ctx.fill();

          // 内环实线呼吸聚焦框
          const innerRingR = node.radius + (7.2 + breath * 1.8) / Math.sqrt(vp.scale);
          ctx.strokeStyle = withAlpha(palette.accentStrong, 0.88);
          ctx.lineWidth = 1.8 / Math.sqrt(vp.scale);
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, innerRingR, 0, Math.PI * 2);
          ctx.stroke();

          // 外环四段准星呼吸聚焦框
          const outerRingR = node.radius + (11.5 + breath * 2.8) / Math.sqrt(vp.scale);
          ctx.save();
          ctx.strokeStyle = withAlpha(blastAmber, 0.78);
          ctx.lineWidth = 1.5 / Math.sqrt(vp.scale);
          const segAngle = Math.PI * 0.28;
          const rotOffset = reducedMotionRef.current ? 0 : pulseProgress * Math.PI * 2;
          for (let q = 0; q < 4; q += 1) {
            const startA = rotOffset + q * (Math.PI / 2) - segAngle / 2;
            ctx.beginPath();
            ctx.arc(pos.x, pos.y, outerRingR, startA, startA + segAngle);
            ctx.stroke();
          }
          ctx.restore();
        }

        // 扇入/扇出能量外环
        const arcRadius = node.radius + 4.2 / Math.sqrt(vp.scale);
        const arcLineW =
          (node.degree >= 4 || isHovered || isActive || isInBlastZone ? 2.35 : 1.8) /
          Math.sqrt(vp.scale);

        ctx.strokeStyle = withAlpha(palette.line, 0.5);
        ctx.lineWidth = 1.1 / Math.sqrt(vp.scale);
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, arcRadius, Math.PI * 0.62, Math.PI * 1.38);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(pos.x, pos.y, arcRadius, -Math.PI * 0.38, Math.PI * 0.38);
        ctx.stroke();

        if (node.inDegree > 0) {
          const inRatio = Math.min(1, Math.max(0.22, node.inDegree / layout.maxInDegree));
          const maxSweep = Math.PI * 0.76;
          const halfSweep = (maxSweep * inRatio) / 2;
          ctx.strokeStyle = isDirectCaller
            ? blastAmber
            : isCascadeCaller
              ? blastCyan
              : palette.dataBlue;
          ctx.lineWidth = arcLineW;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, arcRadius, Math.PI - halfSweep, Math.PI + halfSweep);
          ctx.stroke();
        }

        if (node.outDegree > 0) {
          const outRatio = Math.min(1, Math.max(0.22, node.outDegree / layout.maxOutDegree));
          const maxSweep = Math.PI * 0.76;
          const halfSweep = (maxSweep * outRatio) / 2;
          ctx.strokeStyle = isDirectCaller
            ? blastAmber
            : isCascadeCaller
              ? blastCyan
              : blastEmerald;
          ctx.lineWidth = arcLineW;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, arcRadius, -halfSweep, halfSweep);
          ctx.stroke();
        }

        // 节点核心圆盘与内芯
        if (
          isBlastTarget ||
          isActive ||
          isSelected ||
          isCurrentSimHit ||
          (simStaticMode && isSimChainNode)
        ) {
          ctx.fillStyle = palette.accentStrong;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, node.radius, 0, Math.PI * 2);
          ctx.fill();

          ctx.strokeStyle = palette.surface;
          ctx.lineWidth = 2.1 / Math.sqrt(vp.scale);
          ctx.stroke();

          ctx.fillStyle = palette.surface;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, Math.max(2.8, node.radius * 0.36), 0, Math.PI * 2);
          ctx.fill();
        } else {
          const ringStroke = isDirectCaller
            ? blastAmber
            : isCascadeCaller
              ? blastCyan
              : isDownstreamCallee
                ? blastEmerald
                : isRagHit
                  ? sonarViolet
                  : isSimChainNode
                    ? palette.accentStrong
                    : groupColor;

          ctx.fillStyle = isDirectCaller
            ? withAlpha(blastAmber, darkTheme ? 0.22 : 0.14)
            : isCascadeCaller
              ? withAlpha(blastCyan, darkTheme ? 0.2 : 0.12)
              : isHovered || isSimChainNode
                ? palette.accentSoft
                : palette.surface;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, node.radius, 0, Math.PI * 2);
          ctx.fill();

          ctx.strokeStyle = ringStroke;
          ctx.lineWidth =
            (isDirectCaller || isCascadeCaller || isHovered || isRagHit || isSimChainNode
              ? 2.3
              : 1.7) / Math.sqrt(vp.scale);
          ctx.stroke();

          ctx.fillStyle = ringStroke;
          ctx.beginPath();
          ctx.arc(pos.x, pos.y, Math.max(2.5, node.radius * 0.34), 0, Math.PI * 2);
          ctx.fill();
        }

        // 4D. 标注分析起点和反向依赖距离
        if (!simActive && hasBlastField && (isBlastTarget || isDirectCaller || isCascadeCaller)) {
          const badgeText = isBlastTarget
            ? '当前模块'
            : isDirectCaller
              ? '直接波及 · 1 跳'
              : `间接波及 · ${blastHop} 跳`;
          const badgeStroke = isBlastTarget
            ? palette.accentStrong
            : isDirectCaller
              ? blastAmber
              : blastCyan;
          const badgeFill = isBlastTarget
            ? palette.accentSoft
            : isDirectCaller
              ? withAlpha(blastAmber, darkTheme ? 0.24 : 0.14)
              : withAlpha(blastCyan, darkTheme ? 0.22 : 0.13);
          const badgeFontSize = Math.max(8.5, Math.min(10.5, 9.4 / Math.sqrt(vp.scale)));
          ctx.font = `700 ${badgeFontSize}px ${sansFont}`;
          const bw = ctx.measureText(badgeText).width + 11 / Math.sqrt(vp.scale);
          const bh = badgeFontSize + 5.2 / Math.sqrt(vp.scale);
          const topOffset = isBlastTarget ? 16 : 11.5;
          const by = pos.y - arcRadius - topOffset / Math.sqrt(vp.scale) - bh / 2;

          ctx.fillStyle = palette.surface;
          traceRoundedRect(ctx, pos.x - bw / 2, by, bw, bh, bh / 2);
          ctx.fill();

          ctx.fillStyle = badgeFill;
          ctx.strokeStyle = withAlpha(badgeStroke, 0.85);
          ctx.lineWidth = 1.15 / Math.sqrt(vp.scale);
          traceRoundedRect(ctx, pos.x - bw / 2, by, bw, bh, bh / 2);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = palette.ink;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(badgeText, pos.x, by + bh / 2 + 0.3 / Math.sqrt(vp.scale));
        }

        // 4E. 底部模块短文件名标签
        const shouldDrawLabel =
          isHovered ||
          isSelected ||
          isInBlastZone ||
          isRagHit ||
          isActive ||
          isSimChainNode ||
          layoutMode === 'layered' ||
          vp.scale >= 0.68 ||
          node.degree >= 2;

        if (shouldDrawLabel) {
          const fontSize = Math.max(9.5, Math.min(12.2, 11 / Math.sqrt(vp.scale)));
          const isEmphasized =
            isHovered || isSelected || isActive || isInBlastZone || isRagHit || isSimChainNode;
          ctx.font = `${isEmphasized ? 650 : 550} ${fontSize}px ${sansFont}`;
          const textWidth = ctx.measureText(node.label).width;
          const labelY = pos.y + arcRadius + 10.8 / Math.sqrt(vp.scale);
          const boxPadX = 5.8 / Math.sqrt(vp.scale);
          const boxH = fontSize + 5.2 / Math.sqrt(vp.scale);

          ctx.fillStyle = withAlpha(palette.bg, 0.9);
          traceRoundedRect(
            ctx,
            pos.x - textWidth / 2 - boxPadX,
            labelY - boxH / 2,
            textWidth + boxPadX * 2,
            boxH,
            4.5 / Math.sqrt(vp.scale),
          );
          ctx.fill();

          ctx.fillStyle = isBlastTarget
            ? palette.accentStrong
            : isDirectCaller
              ? blastAmber
              : isCascadeCaller
                ? blastCyan
                : isRagHit
                  ? sonarViolet
                  : palette.ink;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(node.label, pos.x, labelY);
        }

        ctx.restore();
      }

      ctx.restore(); // 退出拓扑世界坐标系

      // 4.5 屏幕像素空间绘制仿真序号信标（① ② ③ ④）
      if (simActive) {
        for (let sIdx = 0; sIdx < simulationPlan.steps.length; sIdx += 1) {
          const stepInfo = simulationPlan.steps[sIdx];
          const stepNode = nodeMap.get(stepInfo.nodeId);
          const stepWorld = nodePosMap.get(stepInfo.nodeId);
          if (!stepNode || !stepWorld) continue;

          const sx = stepWorld.x * vp.scale + vp.panX;
          const sy = stepWorld.y * vp.scale + vp.panY;
          const screenR = stepNode.radius * vp.scale;
          const isReached = simStaticMode || sIdx <= simStageIdx;
          const isNow = !simStaticMode && sIdx === simStageIdx;

          const badgeX = sx + screenR * 0.75 + 6;
          const badgeY = sy - screenR * 0.75 - 6;
          const badgeRadius = simStaticMode || isNow ? 10.5 : 9;

          ctx.save();
          ctx.fillStyle = isReached ? palette.accentStrong : palette.surface;
          ctx.strokeStyle = isReached ? palette.surface : palette.accent;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.arc(badgeX, badgeY, badgeRadius, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = isReached ? palette.surface : palette.accentStrong;
          ctx.font = `700 ${simStaticMode || isNow ? 11 : 10}px ${sansFont}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(stepInfo.circledBadge, badgeX, badgeY + 0.5);
          ctx.restore();
        }
      }

      // 5. 悬停模块的依赖与影响统计
      if (hoveredId) {
        const hoveredNode = nodeMap.get(hoveredId);
        const worldPos = hoveredNode ? nodePosMap.get(hoveredId) : undefined;
        if (hoveredNode && worldPos) {
          const sx = worldPos.x * vp.scale + vp.panX;
          const sy = worldPos.y * vp.scale + vp.panY;
          const layerSpec = ARCH_LAYER_MAP[hoveredNode.layerId];
          const hoverBlast = computeBlastRadius(hoveredNode.id, layout.edges);
          const directCallers = hoverBlast?.directCount ?? hoveredNode.inDegree;
          const cascadeCallers = hoverBlast?.cascadeCount ?? 0;
          const dependencyCount = hoverBlast?.downstreamSet.size ?? 0;
          const impactLine = `上游依赖 ${dependencyCount} · 下游波及（直接 ${directCallers} / 间接 ${cascadeCallers}）`;

          const cardPadX = 12;
          const cardPadY = 9;
          const titleText = hoveredNode.label;
          const badgeText = `${layerSpec.badge} ${layerSpec.shortTitle}`;

          ctx.save();
          ctx.font = `650 11.5px ${sansFont}`;
          const titleW = ctx.measureText(titleText).width;
          ctx.font = `650 11px ${monoFont}`;
          const badgeW = ctx.measureText(badgeText).width + 10;
          ctx.font = `600 11px ${sansFont}`;
          const impactW = ctx.measureText(impactLine).width;

          const cardW = Math.max(
            204,
            Math.min(296, Math.max(titleW + badgeW + 14, impactW) + cardPadX * 2),
          );
          const cardH = 56;

          let cardX = sx + hoveredNode.radius * vp.scale + 16;
          let cardY = sy - cardH / 2;
          if (cardX + cardW > width - 12) {
            cardX = sx - hoveredNode.radius * vp.scale - cardW - 16;
          }
          cardX = Math.max(12, Math.min(Math.max(12, width - cardW - 12), cardX));
          cardY = Math.max(62, Math.min(Math.max(62, height - cardH - 50), cardY));

          ctx.shadowColor = withAlpha(palette.ink, 0.16);
          ctx.shadowBlur = 16;
          ctx.shadowOffsetY = 5;
          ctx.fillStyle = palette.surface;
          traceRoundedRect(ctx, cardX, cardY, cardW, cardH, 10);
          ctx.fill();

          ctx.shadowBlur = 0;
          ctx.shadowOffsetY = 0;
          ctx.strokeStyle =
            directCallers + cascadeCallers > 0 ? withAlpha(blastAmber, 0.7) : palette.accentBorder;
          ctx.lineWidth = 1;
          ctx.stroke();

          ctx.fillStyle = directCallers + cascadeCallers > 0 ? blastAmber : blastEmerald;
          traceRoundedRect(ctx, cardX + 2.5, cardY + 8, 3, cardH - 16, 1.5);
          ctx.fill();

          ctx.fillStyle = palette.ink;
          ctx.font = `650 11.5px ${sansFont}`;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'top';
          ctx.fillText(
            titleText,
            cardX + cardPadX + 2,
            cardY + cardPadY,
            cardW - badgeW - cardPadX * 2 - 8,
          );

          const bx = cardX + cardW - cardPadX - badgeW;
          const by = cardY + cardPadY - 1;
          ctx.fillStyle = withAlpha(palette[layerSpec.colorKey], 0.14);
          traceRoundedRect(ctx, bx, by, badgeW, 16, 4);
          ctx.fill();
          ctx.fillStyle = palette.ink;
          ctx.font = `650 11px ${monoFont}`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(badgeText, bx + badgeW / 2, by + 8.5);

          ctx.fillStyle = palette.ink;
          ctx.font = `600 11px ${sansFont}`;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(impactLine, cardX + cardPadX + 2, cardY + 39);

          ctx.restore();
        }
      }

      ctx.restore();
    },
    [
      activeBlastSummary,
      activeNodeId,
      getNodeWorldPos,
      highlightedSet,
      layout.edges,
      layout.galaxyOuterRadius,
      layout.layeredGeometry,
      layout.maxInDegree,
      layout.maxOutDegree,
      layout.nodes,
      layoutMode,
      selectedJumpId,
      simulationPlan,
      staticBlastAnchorId,
    ],
  );

  // 1. 监听主题属性切换、容器尺寸变化与可见性
  useEffect(() => {
    const rootEl = rootRef.current;
    const stageEl = stageRef.current;
    if (!rootEl || !stageEl) return;

    const refreshPalette = () => {
      paletteRef.current = readPaletteTokens(rootEl);
      requestRedraw();
    };

    refreshPalette();

    const observer = new MutationObserver(() => {
      refreshPalette();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class', 'style'],
    });

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width <= 0 || height <= 0) continue;
        const prev = stageSizeRef.current;
        stageSizeRef.current = { width, height };
        if (prev.width === 0 || prev.height === 0) {
          const fitted = computeFitTransform(
            layout.nodes,
            width,
            height,
            layoutMode,
            layout.layeredGeometry,
            pinnedCoordsRef.current,
            embedded,
          );
          viewportRef.current = fitted;
          setZoomPercent(Math.round(fitted.scale * 100));
        }
        requestRedraw();
      }
    });
    resizeObserver.observe(stageEl);

    const intersectionObserver =
      typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver(
            (entries) => {
              const entry = entries[0];
              if (!entry) return;
              isVisibleRef.current = entry.isIntersecting;
              setIsCanvasVisible(entry.isIntersecting);
            },
            { threshold: 0.05 },
          )
        : null;
    intersectionObserver?.observe(rootEl);

    return () => {
      observer.disconnect();
      resizeObserver.disconnect();
      intersectionObserver?.disconnect();
    };
  }, [embedded, layout.layeredGeometry, layout.nodes, layoutMode, requestRedraw]);

  // 2. 拓扑数据变更时重置锚定并自动全图居中
  useEffect(() => {
    if (lastSignatureRef.current !== layout.signature) {
      lastSignatureRef.current = layout.signature;
      pinnedCoordsRef.current.clear();
      hoveredNodeIdRef.current = null;
      simElapsedMsRef.current = 0;
      lastReportedStepRef.current = 0;
      const { width, height } = stageSizeRef.current;
      if (width > 0 && height > 0) {
        const fitted = computeFitTransform(
          layout.nodes,
          width,
          height,
          layoutMode,
          layout.layeredGeometry,
          pinnedCoordsRef.current,
          embedded,
        );
        viewportRef.current = fitted;
        requestAnimationFrame(() => {
          setSimActiveStepIdx(0);
          setZoomPercent(Math.round(fitted.scale * 100));
          requestRedraw();
        });
      }
    }
  }, [
    embedded,
    layout.layeredGeometry,
    layout.nodes,
    layout.signature,
    layoutMode,
    requestRedraw,
  ]);

  // 3. 绑定非 passive 滚轮缩放事件
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const handleWheel = (event: WheelEvent) => {
      if (layout.nodes.length === 0) return;
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const sx = event.clientX - rect.left;
      const sy = event.clientY - rect.top;
      const factor = event.deltaY < 0 ? 1.12 : 0.89;
      zoomAtPoint(viewportRef.current.scale * factor, sx, sy);
    };

    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      canvas.removeEventListener('wheel', handleWheel);
    };
  }, [layout.nodes.length, zoomAtPoint]);

  // 4. 驱动稳态重绘、爆炸半径脉冲、语义声呐波与请求流仿真时钟
  useEffect(() => {
    const mediaQuery =
      typeof window !== 'undefined' && window.matchMedia
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;

    const syncReducedMotion = () => {
      const reduced = mediaQuery?.matches ?? false;
      reducedMotionRef.current = reduced;
      setIsReducedMotion(reduced);
      drawScene(pulsePhaseRef.current);
    };
    syncReducedMotion();

    mediaQuery?.addEventListener('change', syncReducedMotion);

    const shouldAnimate =
      isCanvasVisible &&
      !reducedMotionRef.current &&
      (layout.edges.length > 0 ||
        Boolean(staticBlastAnchorId) ||
        highlightedSet.size > 0 ||
        (isSimulating && simulationPlan.steps.length > 0));
    let rafId = 0;
    let lastTs = 0;

    if (shouldAnimate) {
      const stepFrame = (ts: number) => {
        if (!isVisibleRef.current || reducedMotionRef.current || document.hidden) {
          rafId = 0;
          return;
        }
        if (lastTs === 0) lastTs = ts;
        const dt = Math.min(64, ts - lastTs);
        lastTs = ts;
        pulsePhaseRef.current = (pulsePhaseRef.current + dt * 0.00032) % 1;

        if (isSimulatingRef.current && simulationPlan.steps.length > 0) {
          simElapsedMsRef.current += dt;
          const totalMs = Math.max(
            SIM_HOP_DURATION_MS,
            simulationPlan.steps.length * SIM_HOP_DURATION_MS,
          );
          const nextStepIdx = Math.min(
            simulationPlan.steps.length - 1,
            Math.floor((simElapsedMsRef.current % totalMs) / SIM_HOP_DURATION_MS),
          );
          if (nextStepIdx !== lastReportedStepRef.current) {
            lastReportedStepRef.current = nextStepIdx;
            setSimActiveStepIdx(nextStepIdx);
            const hitStep = simulationPlan.steps[nextStepIdx];
            if (simSyncSourceRef.current && hitStep?.nodePath) {
              onSelectPathRef.current?.(hitStep.nodePath);
            }
          }
        }

        drawScene(pulsePhaseRef.current);
        rafId = window.requestAnimationFrame(stepFrame);
      };
      const onVisibilityChange = () => {
        if (!document.hidden && !rafId && isVisibleRef.current && !reducedMotionRef.current) {
          lastTs = 0;
          rafId = window.requestAnimationFrame(stepFrame);
        }
      };
      document.addEventListener('visibilitychange', onVisibilityChange);
      if (!document.hidden) {
        rafId = window.requestAnimationFrame(stepFrame);
      }
      return () => {
        document.removeEventListener('visibilitychange', onVisibilityChange);
        mediaQuery?.removeEventListener('change', syncReducedMotion);
        if (rafId) {
          window.cancelAnimationFrame(rafId);
        }
      };
    } else {
      drawScene(pulsePhaseRef.current);
    }

    return () => {
      mediaQuery?.removeEventListener('change', syncReducedMotion);
      if (rafId) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [
    drawScene,
    highlightedSet.size,
    isCanvasVisible,
    isSimulating,
    layout.edges.length,
    renderTick,
    simulationPlan.steps,
    staticBlastAnchorId,
  ]);

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || layout.nodes.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const sx = event.clientX - rect.left;
    const sy = event.clientY - rect.top;
    const hit = hitTestNode(sx, sy);

    event.currentTarget.setPointerCapture(event.pointerId);

    if (hit) {
      dragSessionRef.current = {
        pointerId: event.pointerId,
        mode: 'node',
        nodeId: hit.id,
        startScreenX: sx,
        startScreenY: sy,
        lastScreenX: sx,
        lastScreenY: sy,
        movedDistance: 0,
      };
      hoveredNodeIdRef.current = hit.id;
      setCursorStyle('grabbing');
      requestRedraw();
    } else {
      dragSessionRef.current = {
        pointerId: event.pointerId,
        mode: 'pan',
        startScreenX: sx,
        startScreenY: sy,
        lastScreenX: sx,
        lastScreenY: sy,
        movedDistance: 0,
      };
      setCursorStyle('grabbing');
    }
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const sx = event.clientX - rect.left;
    const sy = event.clientY - rect.top;
    const session = dragSessionRef.current;

    if (session && session.pointerId === event.pointerId) {
      const dx = sx - session.lastScreenX;
      const dy = sy - session.lastScreenY;
      session.movedDistance += Math.hypot(dx, dy);
      session.lastScreenX = sx;
      session.lastScreenY = sy;

      if (session.mode === 'node' && session.nodeId) {
        const target = layout.nodes.find((n) => n.id === session.nodeId);
        if (target) {
          const current = getNodeWorldPos(target);
          pinnedCoordsRef.current.set(target.id, {
            x: current.x + dx / viewportRef.current.scale,
            y: current.y + dy / viewportRef.current.scale,
          });
          requestRedraw();
        }
      } else if (session.mode === 'pan') {
        viewportRef.current = {
          ...viewportRef.current,
          panX: viewportRef.current.panX + dx,
          panY: viewportRef.current.panY + dy,
        };
        requestRedraw();
      }
      return;
    }

    const hovered = hitTestNode(sx, sy);
    const nextHoverId = hovered?.id ?? null;
    if (nextHoverId !== hoveredNodeIdRef.current) {
      hoveredNodeIdRef.current = nextHoverId;
      requestRedraw();
    }
    setCursorStyle(hovered ? (hovered.path ? 'pointer' : 'grab') : 'grab');
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const session = dragSessionRef.current;
    if (!session || session.pointerId !== event.pointerId) return;

    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }

    const totalMove = Math.hypot(
      session.lastScreenX - session.startScreenX,
      session.lastScreenY - session.startScreenY,
    );

    if (session.mode === 'node' && session.nodeId && totalMove < CLICK_THRESHOLD_PX) {
      const clickedNode = layout.nodes.find((n) => n.id === session.nodeId);
      if (clickedNode) {
        setMutedBlastForPath(null);
        setSelectedJumpId(clickedNode.path ? '' : clickedNode.id);
        if (clickedNode.path) {
          onSelectPath?.(clickedNode.path);
        }
        requestRedraw();
      }
    } else if (session.mode === 'pan' && totalMove < CLICK_THRESHOLD_PX) {
      if (selectedJumpId) {
        setSelectedJumpId('');
      } else if (activeFilePath) {
        setMutedBlastForPath((prev) => (prev === activeFilePath ? null : activeFilePath));
      }
      requestRedraw();
    }

    dragSessionRef.current = null;
    const rect = event.currentTarget.getBoundingClientRect();
    const hovered = hitTestNode(event.clientX - rect.left, event.clientY - rect.top);
    setCursorStyle(hovered ? (hovered.path ? 'pointer' : 'grab') : 'grab');
  };

  const handlePointerLeave = () => {
    if (!dragSessionRef.current && hoveredNodeIdRef.current !== null) {
      hoveredNodeIdRef.current = null;
      requestRedraw();
    }
  };

  const handleCanvasKeyDown = (event: React.KeyboardEvent<HTMLCanvasElement>) => {
    const PAN_STEP = 36;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      viewportRef.current = { ...viewportRef.current, panX: viewportRef.current.panX + PAN_STEP };
      requestRedraw();
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      viewportRef.current = { ...viewportRef.current, panX: viewportRef.current.panX - PAN_STEP };
      requestRedraw();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      viewportRef.current = { ...viewportRef.current, panY: viewportRef.current.panY + PAN_STEP };
      requestRedraw();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      viewportRef.current = { ...viewportRef.current, panY: viewportRef.current.panY - PAN_STEP };
      requestRedraw();
    } else if (event.key === '+' || event.key === '=') {
      event.preventDefault();
      zoomAtPoint(viewportRef.current.scale * 1.15);
    } else if (event.key === '-') {
      event.preventDefault();
      zoomAtPoint(viewportRef.current.scale * 0.87);
    } else if (event.key === '0') {
      event.preventDefault();
      handleResetView();
    }
  };

  const swatchCssVar: Record<PaletteColorKey, string> = {
    accent: 'var(--accent)',
    dataBlue: 'var(--data-blue)',
    dataGreen: 'var(--data-green)',
    dataAmber: 'var(--data-amber)',
    dataRose: 'var(--data-rose)',
    dataPlum: 'var(--data-plum)',
  };

  const rootClassName = [
    'cs-ac-root',
    embedded ? 'is-embedded' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <section ref={rootRef} className={rootClassName} aria-labelledby={titleId}>
      <span id={titleId} className="visually-hidden">
        架构依赖图
      </span>

      <header className="cs-ac-hud-top">
        <div className="cs-ac-hud-left">
          <div className="cs-ac-mode-switch" role="group" aria-label="架构拓扑布局模式切换">
            <button
              type="button"
              className={`cs-ac-mode-btn ${layoutMode === 'galaxy' ? 'is-active' : ''}`}
              aria-pressed={layoutMode === 'galaxy'}
              onClick={() => handleSwitchLayoutMode('galaxy')}
              title="切换至力导向依赖图"
            >
              <Orbit size={12} aria-hidden="true" />
              <span>力导向依赖图</span>
            </button>
            <button
              type="button"
              className={`cs-ac-mode-btn ${layoutMode === 'layered' ? 'is-active' : ''}`}
              aria-pressed={layoutMode === 'layered'}
              onClick={() => handleSwitchLayoutMode('layered')}
              title="切换至四层架构泳道视图 (L1 UI ➔ L2 API ➔ L3 SVC ➔ L4 CORE)"
            >
              <Layers size={12} aria-hidden="true" />
              <span>四层架构泳道</span>
            </button>
          </div>

          {layout.nodes.length > 0 ? (
            <>
              <span className="cs-ac-hud-divider" aria-hidden="true" />
              <button
                type="button"
                className={`cs-ac-sim-btn ${isSimulating ? 'is-running' : ''}`}
                aria-pressed={isSimulating}
                onClick={handleToggleSimulation}
                title={
                  isSimulating
                    ? '停止请求流模拟'
                    : '按架构分层模拟请求流'
                }
              >
                <span>{isSimulating ? '停止仿真' : '模拟请求流'}</span>
              </button>
            </>
          ) : null}

          {!hudRightSlot ? (
            <span className="cs-ac-stat-chip">
              {layout.nodes.length} 个节点 · {layout.edges.length} 条依赖边
            </span>
          ) : null}
        </div>

        {hudRightSlot ? <div className="cs-ac-hud-right">{hudRightSlot}</div> : null}
      </header>

      <div ref={stageRef} className="cs-ac-stage">
        <canvas
          ref={canvasRef}
          className="cs-ac-canvas"
          style={{ cursor: layout.nodes.length > 0 ? cursorStyle : 'default' }}
          tabIndex={layout.nodes.length > 0 ? 0 : -1}
          role="img"
          aria-label="架构依赖拓扑交互画布"
          aria-hidden={layout.nodes.length === 0 ? true : undefined}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onPointerLeave={handlePointerLeave}
          onKeyDown={handleCanvasKeyDown}
        />

        {layout.nodes.length === 0 ? (
          <div className="cs-ac-empty" role="status">
            <span className="cs-ac-empty-icon" aria-hidden="true">
              <Crosshair size={18} />
            </span>
            <strong>暂无架构拓扑节点</strong>
          </div>
        ) : (
          <>
            {isSimulating && simulationPlan.steps.length > 0 ? (
              <div
                className="cs-ac-sim-capsule"
                role="region"
                aria-label="请求流模拟进度"
              >
                {(() => {
                  const safeIdx = Math.min(simActiveStepIdx, simulationPlan.steps.length - 1);
                  const activeStep = simulationPlan.steps[safeIdx] ?? simulationPlan.steps[0];
                  return (
                    <>
                      <span className="cs-ac-sim-pulse" aria-hidden="true" />
                      <span className="cs-ac-sim-step-tag">
                        {isReducedMotion
                          ? `共 ${simulationPlan.steps.length} 步`
                          : `步骤 ${activeStep.stepNumber}/${simulationPlan.steps.length}`}
                      </span>

                      <div className="cs-ac-sim-track" aria-label="请求流模拟步骤">
                        {simulationPlan.steps.map((step, idx) => {
                          const isCurrent = !isReducedMotion && idx === safeIdx;
                          return (
                            <span key={step.nodeId} className="cs-ac-sim-hop-item">
                              {idx > 0 ? (
                                <span className="cs-ac-sim-arrow" aria-hidden="true">
                                  ──▶
                                </span>
                              ) : null}
                              <button
                                type="button"
                                className={`cs-ac-sim-node-btn ${
                                  isCurrent || isReducedMotion ? 'is-current' : ''
                                }`}
                                onClick={() => handleJumpSimulationStep(idx)}
                                title={step.nodePath ? `查看源码 ${step.nodePath}` : `切换至步骤 ${step.stepNumber}`}
                              >
                                <span>{step.circledBadge}</span>
                                <span>{step.nodeLabel}</span>
                              </button>
                            </span>
                          );
                        })}
                      </div>

                      {!isReducedMotion ? (
                        <button
                          type="button"
                          className="cs-ac-sim-follow-btn"
                          aria-pressed={simSyncSource}
                          onClick={() => setSimSyncSource((prev) => !prev)}
                          title="随模拟步骤显示对应模块的源码"
                        >
                          <Link2 size={10} aria-hidden="true" />
                          <span>联动源码</span>
                        </button>
                      ) : null}
                    </>
                  );
                })()}
              </div>
            ) : activeBlastSummary ? (
              <div className="cs-ac-legend" aria-hidden="true">
                <span className="cs-ac-legend-tag">调用影响面</span>
                <span className="cs-ac-legend-item">
                  <span className="cs-ac-legend-line" style={{ backgroundColor: '#d97706' }} />
                  <span>下游波及（直接 {activeBlastSummary.directCount}）</span>
                </span>
                <span className="cs-ac-legend-item">
                  <span className="cs-ac-legend-line is-dashed" />
                  <span>下游波及（间接 {activeBlastSummary.cascadeCount}）</span>
                </span>
                <span className="cs-ac-legend-item">
                  <span className="cs-ac-legend-line" style={{ backgroundColor: '#059669' }} />
                  <span>上游依赖 {activeBlastSummary.downstreamSet.size}</span>
                </span>
              </div>
            ) : groupLegend.length > 0 ? (
              <div className="cs-ac-legend" aria-hidden="true">
                {groupLegend.map(([groupName, colorKey]) => (
                  <span key={groupName} className="cs-ac-legend-item">
                    <span
                      className="cs-ac-legend-swatch"
                      style={{ backgroundColor: swatchCssVar[colorKey] }}
                    />
                    <span>{groupName}</span>
                  </span>
                ))}
              </div>
            ) : null}

            <div className="cs-ac-toolbar" role="toolbar" aria-label="拓扑画布视角控制">
              <button
                type="button"
                className="cs-ac-tool-btn"
                aria-label="放大"
                title="放大视图 (+)"
                onClick={() => zoomAtPoint(viewportRef.current.scale * 1.18)}
              >
                <Plus size={12} aria-hidden="true" />
              </button>
              <span className="cs-ac-zoom-readout" aria-live="polite">
                {zoomPercent}%
              </span>
              <button
                type="button"
                className="cs-ac-tool-btn"
                aria-label="缩小"
                title="缩小视图 (-)"
                onClick={() => zoomAtPoint(viewportRef.current.scale * 0.85)}
              >
                <Minus size={12} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="cs-ac-tool-btn"
                aria-label="重置视角"
                title="重置视角 (0)"
                onClick={handleResetView}
              >
                <Maximize2 size={11} aria-hidden="true" />
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  );
}
