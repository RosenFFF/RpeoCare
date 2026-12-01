'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  Braces,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  FileCode2,
  FileText,
  FlaskConical,
  Layers,
  PanelTop,
  Pause,
  Play,
  RotateCcw,
  Shield,
} from 'lucide-react';
import type { SecurityGuardReport, StudioFileRiskSummary } from '@/contracts/studio';
import type { ConstellationEdge, ConstellationNode } from './architecture-constellation';
import type {
  GalaxyEdgeInput,
  GalaxyModuleInput,
  GalaxySceneController,
} from './galaxy-scene';
import { byImportCount, layerNames, mapFilesAndEdges, mapLayer } from './architecture-map-model';
import { layerToStratum, type PlacedStratumTerrace } from './stratified-city-engine';
import './architecture-viewport.css';

const layerIcons = {
  ui: PanelTop,
  api: ArrowLeftRight,
  service: Braces,
  security: Shield,
  test: FlaskConical,
  support: FileText,
};

export interface RichArchitectureNode extends ConstellationNode {
  district?: string;
  lines?: number;
}

export interface RichArchitectureEdge extends ConstellationEdge {
  isReverseLayer?: boolean;
}

export interface HolographicCodeGalaxyProps {
  files: Array<{ path: string; language: string; size: number }>;
  nodes: RichArchitectureNode[];
  edges: RichArchitectureEdge[];
  fileRisks?: StudioFileRiskSummary[];
  securityReport?: SecurityGuardReport | null;
  patchedFiles?: string[];
  highlightedPaths?: string[];
  /** 多源联合爆炸半径震源路径集合（如本机未提交 Git Diff 文件列表） */
  focusPaths?: string[];
  activeFilePath?: string | null;
  onSelectPath?: (path: string) => void;
  /** 点击模块并希望直接展开右侧源码抽屉时回调 */
  onOpenDrawerForPath?: (path: string) => void;
  hudLeftSlot?: ReactNode;
  hudRightSlot?: ReactNode;
}

function normalizePath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function isPathMatch(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  const na = normalizePath(a);
  const nb = normalizePath(b);
  if (!na || !nb) return false;
  return na === nb || na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`);
}

export function formatDisambiguatedModuleLabel(path: string): string {
  const parts = normalizePath(path).split('/').filter(Boolean);
  const tail = parts[parts.length - 1] || path;
  if (parts.length >= 2 && /^(route|page|index|layout)\.(ts|tsx|js|jsx|py|mjs)$/i.test(tail)) {
    const parent = parts[parts.length - 2];
    if (parent.startsWith('[') && parts.length >= 3) {
      return `${parts[parts.length - 3]}/${parent}/${tail}`;
    }
    return `${parent}/${tail}`;
  }
  return tail;
}

const MAX_CITY_BUILDINGS = 96;
const noPaths: string[] = [];
const noRisks: StudioFileRiskSummary[] = [];

export function HolographicCodeGalaxy({
  files,
  nodes,
  edges,
  fileRisks = noRisks,
  securityReport = null,
  patchedFiles = noPaths,
  highlightedPaths = noPaths,
  focusPaths = noPaths,
  activeFilePath,
  onSelectPath,
  onOpenDrawerForPath,
  hudLeftSlot,
  hudRightSlot,
}: HolographicCodeGalaxyProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const labelMapRef = useRef<Map<string, HTMLButtonElement>>(new Map());
  const stratumLabelRef = useRef<Map<number, HTMLElement>>(new Map());
  const sceneRef = useRef<GalaxySceneController | null>(null);

  const handleActivateNode = (path: string) => {
    onSelectPath?.(path);
    onOpenDrawerForPath?.(path);
  };
  const activateRef = useRef(handleActivateNode);
  activateRef.current = handleActivateNode;

  const [status, setStatus] = useState<'loading' | 'ready' | 'fallback'>('loading');
  const [simulating, setSimulating] = useState(false);
  const [showFloatingTags, setShowFloatingTags] = useState(false);
  const [hoveredPath, setHoveredPath] = useState<string | null>(null);
  const [activeTerraces, setActiveTerraces] = useState<PlacedStratumTerrace[]>([]);

  const {
    galaxyNodes,
    galaxyEdges,
    resolvedActivePath,
    centralPath,
    reverseEdgeCount,
    totalCandidateCount,
  } = useMemo(() => {
    const { sourceList, totalCandidateCount: candidateTotal, cleanEdges } = mapFilesAndEdges(
      files,
      nodes,
      edges,
      activeFilePath,
      MAX_CITY_BUILDINGS,
    );
    const activeCanonical = sourceList.find((file) => file.path === activeFilePath)?.path ?? '';
    const multiFocusSet = new Set<string>(
      focusPaths.length > 0
        ? sourceList
            .filter((file) => focusPaths.some((fp) => isPathMatch(fp, file.path)))
            .map((file) => file.path)
        : activeCanonical
          ? [activeCanonical]
          : [],
    );

    const hop1Set = new Set<string>();
    const hop2Set = new Set<string>();
    const downstreamSet = new Set<string>();

    if (multiFocusSet.size > 0) {
      for (const e of cleanEdges) {
        if (multiFocusSet.has(e.to) && !multiFocusSet.has(e.from)) hop1Set.add(e.from);
        if (multiFocusSet.has(e.from) && !multiFocusSet.has(e.to)) downstreamSet.add(e.to);
      }
      for (const e of cleanEdges) {
        if (hop1Set.has(e.to) && !multiFocusSet.has(e.from) && !hop1Set.has(e.from)) {
          hop2Set.add(e.from);
        }
      }
    }

    const degreeMap = new Map<string, number>();
    for (const e of cleanEdges) {
      degreeMap.set(e.from, (degreeMap.get(e.from) || 0) + 1);
      degreeMap.set(e.to, (degreeMap.get(e.to) || 0) + 1);
    }

    const byPath = new Map(nodes.map((node) => [normalizePath(node.path || node.id), node]));
    const builtNodes: GalaxyModuleInput[] = sourceList.map((file) => {
      const matchedGraphNode = byPath.get(normalizePath(file.path));
      const layer = mapLayer(file.path, matchedGraphNode?.group);
      const isHardened = patchedFiles.some((p) => isPathMatch(p, file.path));
      const riskItem = fileRisks.find((r) => isPathMatch(r.path, file.path));
      const reportFindings =
        securityReport?.findings.filter((f) =>
          f.filePath ? isPathMatch(f.filePath, file.path) : false,
        ) || [];
      const isRagHit = highlightedPaths.some((p) => isPathMatch(p, file.path));

      let blastRole: GalaxyModuleInput['blastRole'] = 'neutral';
      if (multiFocusSet.has(file.path)) blastRole = 'focus';
      else if (hop1Set.has(file.path)) blastRole = 'hop1';
      else if (hop2Set.has(file.path)) blastRole = 'hop2';
      else if (downstreamSet.has(file.path)) blastRole = 'downstream';

      const issueCount = isHardened
        ? 0
        : securityReport
          ? reportFindings.length
          : riskItem?.issueCount || 0;

      const riskSeverity = isHardened
        ? 'clean'
        : securityReport
          ? reportFindings.some((f) => f.severity === 'high')
            ? 'high'
            : reportFindings.length > 0
              ? 'medium'
              : 'clean'
          : riskItem?.highestSeverity || 'clean';

      return {
        id: file.path,
        path: file.path,
        shortLabel: formatDisambiguatedModuleLabel(file.path),
        layer,
        district: matchedGraphNode?.district,
        lines: matchedGraphNode?.lines,
        sizeBytes: file.size || 600,
        degree: degreeMap.get(file.path) || 0,
        riskSeverity,
        issueCount,
        isHardened,
        isRagHit,
        blastRole,
      };
    });

    const nodeLayerByPath = new Map(builtNodes.map((n) => [n.path, n.layer]));
    const rawReverseLookup = new Set(
      edges
        .filter((e) => e.isReverseLayer)
        .map((e) => `${normalizePath(e.from)}=>${normalizePath(e.to)}`),
    );

    let revCount = 0;
    const builtEdges: GalaxyEdgeInput[] = cleanEdges.map((e) => {
      const fromLayer = nodeLayerByPath.get(e.from) ?? 'support';
      const toLayer = nodeLayerByPath.get(e.to) ?? 'support';
      const fromStratum = layerToStratum(fromLayer);
      const toStratum = layerToStratum(toLayer);
      // 下层模块反向导入更上层（仅统计严格业务层 ui/api/service/security）
      const strictLayers = new Set(['ui', 'api', 'service', 'security']);
      const computedReverse =
        rawReverseLookup.has(`${normalizePath(e.from)}=>${normalizePath(e.to)}`) ||
        (strictLayers.has(fromLayer) && strictLayers.has(toLayer) && fromStratum > toStratum);
      if (computedReverse) revCount += 1;

      let role: GalaxyEdgeInput['role'] = computedReverse ? 'reverse' : 'ambient';
      if (!computedReverse && multiFocusSet.size > 0) {
        if (multiFocusSet.has(e.to) && hop1Set.has(e.from)) role = 'hop1';
        else if (hop1Set.has(e.to) && hop2Set.has(e.from)) role = 'hop2';
        else if (multiFocusSet.has(e.from) && !multiFocusSet.has(e.to)) role = 'downstream';
      }
      return { from: e.from, to: e.to, role, isReverseLayer: computedReverse };
    });

    return {
      galaxyNodes: builtNodes,
      galaxyEdges: builtEdges,
      resolvedActivePath: activeCanonical,
      centralPath: [...builtNodes].sort(byImportCount)[0]?.path,
      reverseEdgeCount: revCount,
      totalCandidateCount: candidateTotal,
    };
  }, [
    activeFilePath,
    edges,
    fileRisks,
    files,
    focusPaths,
    highlightedPaths,
    nodes,
    patchedFiles,
    securityReport,
  ]);

  const [cursor, setCursor] = useState({ scope: '', index: 0 });
  const orderedEdges = useMemo(() => {
    const direct = (edge: GalaxyEdgeInput) =>
      Number(edge.from === resolvedActivePath || edge.to === resolvedActivePath);
    return [...galaxyEdges].sort((left, right) => direct(right) - direct(left));
  }, [galaxyEdges, resolvedActivePath]);
  const edgeIndex =
    cursor.scope === resolvedActivePath && orderedEdges.length
      ? cursor.index % orderedEdges.length
      : 0;
  const relation = orderedEdges[edgeIndex];

  function stepRelation(step: number) {
    setCursor({
      scope: resolvedActivePath,
      index: (edgeIndex + step + orderedEdges.length) % orderedEdges.length,
    });
  }

  useEffect(() => {
    sceneRef.current?.setInspectedEdge(relation?.from, relation?.to);
  }, [relation?.from, relation?.to, status]);

  useEffect(() => {
    let cancelled = false;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onMotionChange = () => setSimulating(!mq.matches);
    onMotionChange();
    mq.addEventListener('change', onMotionChange);

    const handleFailure = () => {
      sceneRef.current?.dispose();
      sceneRef.current = null;
      hostRef.current?.querySelector('canvas')?.remove();
      if (!cancelled) setStatus('fallback');
    };

    import('./galaxy-scene')
      .then(({ createCodeGalaxyScene }) => {
        if (cancelled || !hostRef.current) return;
        try {
          const ctrl = createCodeGalaxyScene(
            hostRef.current,
            () => labelMapRef.current,
            (path) => activateRef.current(path),
            handleFailure,
            (path) => {
              if (!cancelled) setHoveredPath(path);
            },
            () => stratumLabelRef.current,
            (nextTerraces) => {
              if (!cancelled) setActiveTerraces(nextTerraces);
            },
          );
          sceneRef.current = ctrl;
          setStatus('ready');
        } catch {
          handleFailure();
        }
      })
      .catch(handleFailure);

    return () => {
      cancelled = true;
      mq.removeEventListener('change', onMotionChange);
      sceneRef.current?.dispose();
      sceneRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (status === 'ready') {
      sceneRef.current?.updateData(galaxyNodes, galaxyEdges, resolvedActivePath);
    }
  }, [galaxyEdges, galaxyNodes, resolvedActivePath, status]);

  useEffect(() => {
    if (status === 'ready') {
      sceneRef.current?.setSimulating(simulating);
    }
  }, [simulating, status]);

  useEffect(() => {
    if (status === 'ready') {
      sceneRef.current?.setExternalHover(hoveredPath);
    }
  }, [hoveredPath, status]);

  useEffect(() => {
    sceneRef.current?.invalidate();
  }, [showFloatingTags, hoveredPath, activeTerraces.length]);

  // 中小型仓库（<= 14 个模块）默认展示全部真实文件名，彻底消灭“无字哑巴节点”与模糊分类标签；
  // 大型仓库（> 14 个模块）默认智能展示关键地标（靶心、1-Hop、高风险、各层首要枢纽），点击「文件名」即可全开。
  const compactRepo = galaxyNodes.length <= 14;
  const topLandmarks = useMemo(() => {
    const picked = new Set<string>();
    const seenLayers = new Set<string>();
    for (const n of [...galaxyNodes].sort(byImportCount)) {
      if (!seenLayers.has(n.layer)) {
        seenLayers.add(n.layer);
        picked.add(n.path);
      } else if (picked.size < 10 && n.degree >= 2) {
        picked.add(n.path);
      }
    }
    return picked;
  }, [galaxyNodes]);

  return (
    <div
      className="hcg-root"
      data-scene={status}
      data-flow={
        status !== 'ready' || !relation ? 'unavailable' : simulating ? 'running' : 'paused'
      }
      role="region"
      aria-label="架构依赖拓扑交互画布"
    >
      <div className="hcg-hud-top">
        <div className="hcg-hud-left">
          {hudLeftSlot}
          <button
            type="button"
            className={`hcg-action-btn ${
              simulating && relation && status === 'ready' ? 'is-active' : ''
            }`}
            aria-pressed={simulating && Boolean(relation) && status === 'ready'}
            disabled={status !== 'ready' || !relation}
            onClick={() => setSimulating((v) => !v)}
          >
            {simulating && relation && status === 'ready' ? (
              <Pause size={13} />
            ) : (
              <Play size={13} />
            )}
            <span>{simulating && relation && status === 'ready' ? '暂停流动' : '播放流向'}</span>
          </button>

          <button
            type="button"
            className={`hcg-action-btn ${showFloatingTags ? 'is-active' : ''}`}
            aria-pressed={showFloatingTags}
            aria-label="显示所有文件名"
            disabled={status !== 'ready'}
            onClick={() => setShowFloatingTags((v) => !v)}
            title="切换文件名显示范围"
          >
            {showFloatingTags ? <EyeOff size={13.5} /> : <Eye size={13.5} />}
            <span>文件名</span>
          </button>

          {resolvedActivePath && onOpenDrawerForPath && (
            <button
              type="button"
              className="hcg-action-btn"
              onClick={() => onOpenDrawerForPath(resolvedActivePath)}
            >
              <FileCode2 size={14} />
              <span>查看源码</span>
            </button>
          )}
        </div>

        <div className="hcg-hud-right">
          {hudRightSlot}
          <button
            type="button"
            className="hcg-action-btn"
            disabled={status !== 'ready'}
            onClick={() => sceneRef.current?.resetCamera()}
            title="恢复默认视角"
          >
            <RotateCcw size={13} />
            <span>复位视角</span>
          </button>
        </div>
      </div>

      <div className="hcg-stage" ref={hostRef}>
        {/* 四层悬浮琉璃沙盘左侧空间海拔铭牌 */}
        {status === 'ready' &&
          activeTerraces.map((t) => (
            <div
              key={t.stratum}
              ref={(el) => {
                if (el) stratumLabelRef.current.set(t.stratum, el);
                else stratumLabelRef.current.delete(t.stratum);
              }}
              className="hcg-stratum-plate"
              aria-hidden="true"
            >
              <strong>{t.code}</strong>
              <span>{t.title}</span>
            </div>
          ))}

        {status === 'ready' ? (
          galaxyNodes.map((node) => {
            const isFocus = node.blastRole === 'focus';
            const isHop1 = node.blastRole === 'hop1';
            const isHop2 = node.blastRole === 'hop2';
            const isRisk = node.riskSeverity === 'high' || node.riskSeverity === 'medium';
            const isHovered = hoveredPath === node.path;
            const isEndpoint = node.path === relation?.from || node.path === relation?.to;
            const shouldShowLabel =
              showFloatingTags ||
              compactRepo ||
              isFocus ||
              isHop1 ||
              isRisk ||
              isHovered ||
              node.isRagHit ||
              node.path === centralPath ||
              isEndpoint ||
              topLandmarks.has(node.path);

            if (!shouldShowLabel) return null;

            const LayerIcon = layerIcons[node.layer];
            const isQuiet =
              !isFocus && !isHop1 && !isHop2 && !isRisk && !isHovered && !node.isRagHit && !isEndpoint;

            return (
              <button
                key={node.path}
                type="button"
                ref={(el) => {
                  if (el) labelMapRef.current.set(node.path, el);
                  else labelMapRef.current.delete(node.path);
                }}
                className={[
                  'hcg-node-tag',
                  isFocus ? 'is-focus' : '',
                  isHop1 ? 'is-hop1' : '',
                  isHop2 ? 'is-hop2' : '',
                  isRisk ? 'is-risk' : '',
                  isHovered ? 'is-hovered' : '',
                  isQuiet ? 'is-quiet' : '',
                  isEndpoint ? 'is-endpoint' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                aria-pressed={isFocus}
                aria-label={`${layerNames[node.layer]}：${node.path}`}
                onMouseEnter={() => setHoveredPath(node.path)}
                onMouseLeave={() =>
                  setHoveredPath((prev) => (prev === node.path ? null : prev))
                }
                onClick={() => handleActivateNode(node.path)}
                title={`${layerNames[node.layer]} · ${node.path}，点击查看源码`}
              >
                <LayerIcon className="hcg-role-icon" size={13} aria-hidden="true" />
                <span>{node.shortLabel}</span>
                {node.issueCount && node.issueCount > 0 ? (
                  <span className="hcg-risk-count">{node.issueCount}</span>
                ) : null}
              </button>
            );
          })
        ) : status === 'loading' ? (
          <div className="hcg-fallback-stage" role="status">
            正在构建分层街区沙盘…
          </div>
        ) : (
          <div className="hcg-fallback-stage">
            <Layers size={30} color="var(--accent)" aria-hidden="true" />
            <div className="hcg-fallback-grid">
              {galaxyNodes.map((node) => {
                const LayerIcon = layerIcons[node.layer];
                return (
                  <button
                    key={node.path}
                    type="button"
                    className={`hcg-node-tag ${node.blastRole === 'focus' ? 'is-focus' : ''}`}
                    style={{ position: 'static', transform: 'none' }}
                    aria-label={`${layerNames[node.layer]}：${node.path}`}
                    title={`${layerNames[node.layer]} · ${node.path}`}
                    onClick={() => handleActivateNode(node.path)}
                  >
                    <LayerIcon className="hcg-role-icon" size={14} aria-hidden="true" />
                    <span>{node.shortLabel}</span>
                    {node.issueCount && node.issueCount > 0 ? (
                      <span className="hcg-risk-count">{node.issueCount}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <div className="hcg-hud-bottom">
        <section className="hcg-relation" aria-label="图中依赖">
          <div className="hcg-relation-meta">
            <strong>架构分层</strong>
            <span>
              {totalCandidateCount > galaxyNodes.length
                ? `已显示 ${galaxyNodes.length} / ${totalCandidateCount} 个文件`
                : `${galaxyNodes.length} 个文件`} · {galaxyEdges.length} 条连线
            </span>
          </div>
          {relation ? (
            <>
              <div className="hcg-relation-path" aria-live="polite" aria-atomic="true">
                <button
                  type="button"
                  title={relation.from}
                  onClick={() => handleActivateNode(relation.from)}
                >
                  {formatDisambiguatedModuleLabel(relation.from)}
                </button>
                <span>
                  {relation.isReverseLayer ? '逆向依赖' : '导入'}{' '}
                  <ArrowRight size={14} aria-hidden="true" />
                </span>
                <button
                  type="button"
                  title={relation.to}
                  onClick={() => handleActivateNode(relation.to)}
                >
                  {formatDisambiguatedModuleLabel(relation.to)}
                </button>
              </div>
              {orderedEdges.length > 1 && (
                <div className="hcg-relation-step">
                  <button
                    type="button"
                    aria-label="上一条依赖"
                    onClick={() => stepRelation(-1)}
                  >
                    <ChevronLeft size={16} />
                  </button>
                  <span>
                    {edgeIndex + 1} / {orderedEdges.length}
                  </span>
                  <button
                    type="button"
                    aria-label="下一条依赖"
                    onClick={() => stepRelation(1)}
                  >
                    <ChevronRight size={16} />
                  </button>
                </div>
              )}
            </>
          ) : (
            <span>当前图中的文件未匹配到导入关系</span>
          )}
          {status === 'ready' && (
            <div className="hcg-relation-legend">
              <span>柱高表示代码量，柱宽表示依赖连线数</span>
              {reverseEdgeCount > 0 && (
                <span className="hcg-reverse-alert">
                  <AlertTriangle size={12} aria-hidden="true" />
                  逆向依赖 {reverseEdgeCount} 条
                </span>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
