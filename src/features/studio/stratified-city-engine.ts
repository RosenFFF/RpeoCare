import * as THREE from 'three';
import type { MapLayer } from './architecture-map-model';

/**
 * 方案三王炸形态：「四层悬浮琉璃街区沙盘 × 立体代码晶柱微缩城市（Stratified Code City）」空间几何与渲染引擎。
 *
 * 三维视觉编码体系（Visual Encoding）：
 * 1. 垂直海拔（Y 轴）= 软件架构四层秩序（L1 交互视图 → L2 接口网关 → L3 核心业务与测试 → L4 安全基座与公共设施）
 * 2. 台面分区（X-Z 平面）= 子目录功能街区（District Islands），同目录模块聚合于同一块微浮雕街区底座
 * 3. 晶柱底宽（Footprint）= 模块耦合核心度（入度 + 出度），核心枢纽拥有更稳固宽阔的基座
 * 4. 晶柱高度（Height）= 源码体量（行数 / 字节数对数映射），一眼识别高复杂度巨型模块
 * 5. 顶冠灯塔与光色（Beacon & Rim）= 改动爆炸半径（Focus 翡翠 / 1-Hop 琥珀 / 2-Hop 晴空蓝）与安全隐患（朱砂红呼吸灯）
 */

export type StratumIndex = 0 | 1 | 2 | 3;

export interface CityModuleNode {
  id: string;
  path: string;
  shortLabel: string;
  layer: MapLayer;
  district?: string;
  lines?: number;
  sizeBytes: number;
  degree: number;
  riskSeverity: 'high' | 'medium' | 'low' | 'clean';
  issueCount?: number;
  isHardened: boolean;
  isRagHit: boolean;
  blastRole: 'focus' | 'hop1' | 'hop2' | 'downstream' | 'neutral';
}

export interface CityEdgeInput {
  from: string;
  to: string;
  role: 'hop1' | 'hop2' | 'downstream' | 'reverse' | 'ambient';
  isReverseLayer?: boolean;
}

export interface PlacedCityBuilding {
  path: string;
  stratum: StratumIndex;
  district: string;
  /** 晶柱中心世界坐标（用于标签锚定与相机对焦） */
  position: THREE.Vector3;
  /** 台面接触点 Y 坐标 */
  baseY: number;
  /** 晶柱顶冠点 Y 坐标 */
  topY: number;
  /** 晶柱底面半宽 */
  halfWidth: number;
  /** 晶柱总高度 */
  height: number;
  /** 射线拾取包络半径 */
  radius: number;
}

export interface PlacedDistrictPad {
  stratum: StratumIndex;
  name: string;
  centerX: number;
  centerZ: number;
  y: number;
  width: number;
  depth: number;
}

export interface PlacedStratumTerrace {
  stratum: StratumIndex;
  code: string;
  title: string;
  y: number;
  width: number;
  depth: number;
  moduleCount: number;
}

export interface StratifiedCityLayoutResult {
  buildings: PlacedCityBuilding[];
  districts: PlacedDistrictPad[];
  terraces: PlacedStratumTerrace[];
}

export const STRATUM_SPECS: ReadonlyArray<{
  index: StratumIndex;
  code: string;
  title: string;
}> = [
  { index: 0, code: 'L1 · UI', title: '交互视图层' },
  { index: 1, code: 'L2 · API', title: '接口网关层' },
  { index: 2, code: 'L3 · SVC', title: '业务与验证层' },
  { index: 3, code: 'L4 · CORE', title: '安全与基座层' },
];

export function layerToStratum(layer: MapLayer): StratumIndex {
  switch (layer) {
    case 'ui':
      return 0;
    case 'api':
      return 1;
    case 'service':
    case 'test':
      return 2;
    case 'security':
    case 'support':
    default:
      return 3;
  }
}

export function inferDistrictName(filePath: string, explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  const clean = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = clean.split('/').filter(Boolean);
  if (parts.length <= 1) return 'root';
  const dirParts = parts.slice(0, -1).filter((seg) => seg !== 'src' && !seg.startsWith('['));
  if (dirParts.length === 0) return parts[0];
  return dirParts.slice(0, 2).join('/');
}

function computeBuildingDimensions(node: CityModuleNode): { halfWidth: number; height: number } {
  const estLines = node.lines && node.lines > 0 ? node.lines : Math.max(18, Math.round((node.sizeBytes || 600) / 34));
  // 对数映射高度，既保证小文件清晰可点，又让巨型文件呈现高塔地标感
  const normLines = Math.min(1, Math.log10(Math.max(12, estLines)) / 3.15);
  const height = 0.42 + normLines * 0.96;
  const halfWidth = Math.min(0.42, 0.22 + Math.min(node.degree, 8) * 0.024);
  return { halfWidth, height };
}

/**
 * 计算四层悬浮琉璃街区与立体代码晶柱的确定性三维空间坐标。
 * 支持从 1 个文件到 96+ 个文件的大规模工程平滑排布、零重叠。
 */
export function computeStratifiedCityLayout(
  nodes: CityModuleNode[],
  edges: CityEdgeInput[],
  portrait: boolean,
): StratifiedCityLayoutResult {
  if (nodes.length === 0) {
    return { buildings: [], districts: [], terraces: [] };
  }

  // 按四层架构分组
  const byStratum = new Map<StratumIndex, CityModuleNode[]>();
  for (const node of nodes) {
    const s = layerToStratum(node.layer);
    const list = byStratum.get(s) ?? [];
    list.push(node);
    byStratum.set(s, list);
  }

  const activeStrata = ([0, 1, 2, 3] as StratumIndex[]).filter(
    (s) => (byStratum.get(s)?.length ?? 0) > 0,
  );

  // 动态计算各层海拔高度：层数越多间距越舒展，单层居中
  const gapY = activeStrata.length <= 2 ? 2.05 : activeStrata.length === 3 ? 1.78 : 1.56;
  const topOffset = ((activeStrata.length - 1) * gapY) / 2;
  const stratumYMap = new Map<StratumIndex, number>();
  activeStrata.forEach((s, idx) => {
    stratumYMap.set(s, topOffset - idx * gapY);
  });

  // 预计算连接重心倾向，使有上下游调用关系的模块在水平面上尽量上下对齐，减少斜跨乱线
  const peerHintX = new Map<string, number>();
  const buildings: PlacedCityBuilding[] = [];
  const districts: PlacedDistrictPad[] = [];
  const terraces: PlacedStratumTerrace[] = [];

  let maxTerraceW = portrait ? 4.2 : 5.8;
  let maxTerraceD = portrait ? 3.2 : 2.8;

  // 自顶向下（或按模块密度）排布每一层内的街区与建筑晶柱
  for (const stratum of activeStrata) {
    const layerNodes = [...(byStratum.get(stratum) ?? [])];
    const baseY = stratumYMap.get(stratum)!;

    // 在本层内部按子目录街区分桶
    const districtBuckets = new Map<string, CityModuleNode[]>();
    for (const node of layerNodes) {
      const dName = inferDistrictName(node.path, node.district);
      const bucket = districtBuckets.get(dName) ?? [];
      bucket.push(node);
      districtBuckets.set(dName, bucket);
    }

    const sortedDistricts = [...districtBuckets.entries()].sort(
      (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
    );

    // 计算每个街区内部网格尺寸
    interface PreparedDistrict {
      name: string;
      width: number;
      depth: number;
      items: Array<{
        node: CityModuleNode;
        localX: number;
        localZ: number;
        halfWidth: number;
        height: number;
      }>;
    }

    const prepared: PreparedDistrict[] = sortedDistricts.map(([name, items]) => {
      const ordered = [...items].sort((a, b) => {
        const ha = peerHintX.get(a.path);
        const hb = peerHintX.get(b.path);
        if (ha !== undefined && hb !== undefined && Math.abs(ha - hb) > 0.2) return ha - hb;
        return b.degree - a.degree || a.path.localeCompare(b.path);
      });

      const cols = Math.max(
        1,
        Math.ceil(Math.sqrt(ordered.length * (portrait ? 1.05 : 1.65))),
      );
      const rows = Math.ceil(ordered.length / cols);
      const cellX = 1.44;
      const cellZ = 1.22;

      const placedItems = ordered.map((node, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const rowCount = row === rows - 1 ? ordered.length - row * cols : cols;
        const localX = (col - (rowCount - 1) / 2) * cellX;
        const localZ = (row - (rows - 1) / 2) * cellZ;
        const { halfWidth, height } = computeBuildingDimensions(node);
        return { node, localX, localZ, halfWidth, height };
      });

      const padMargin = 0.48;
      const width = Math.max(1.24, (cols - 1) * cellX + 0.78 + padMargin);
      const depth = Math.max(1.12, (rows - 1) * cellZ + 0.72 + padMargin);
      return { name, width, depth, items: placedItems };
    });

    // 将本层的多个街区岛屿进行水平流式排布（Shelf Packing）
    const maxRowWidth = portrait
      ? Math.max(4.8, Math.sqrt(layerNodes.length) * 2.5)
      : Math.max(6.8, Math.sqrt(layerNodes.length) * 3.5);
    const districtGapX = 0.68;
    const districtGapZ = 0.56;

    const shelves: PreparedDistrict[][] = [];
    let currentShelf: PreparedDistrict[] = [];
    let currentShelfW = 0;

    for (const dist of prepared) {
      const nextW = currentShelf.length === 0 ? dist.width : currentShelfW + districtGapX + dist.width;
      if (currentShelf.length > 0 && nextW > maxRowWidth) {
        shelves.push(currentShelf);
        currentShelf = [dist];
        currentShelfW = dist.width;
      } else {
        currentShelf.push(dist);
        currentShelfW = nextW;
      }
    }
    if (currentShelf.length > 0) shelves.push(currentShelf);

    const shelfDepths = shelves.map((shelf) => Math.max(...shelf.map((d) => d.depth)));
    const totalDepth =
      shelfDepths.reduce((acc, d) => acc + d, 0) + Math.max(0, shelves.length - 1) * districtGapZ;
    let cursorZ = -totalDepth / 2;
    let layerMaxW = 0;

    shelves.forEach((shelf, sIdx) => {
      const shelfD = shelfDepths[sIdx];
      const shelfW =
        shelf.reduce((acc, d) => acc + d.width, 0) + Math.max(0, shelf.length - 1) * districtGapX;
      layerMaxW = Math.max(layerMaxW, shelfW);
      let cursorX = -shelfW / 2;
      const centerZ = cursorZ + shelfD / 2;

      for (const dist of shelf) {
        const centerX = cursorX + dist.width / 2;
        districts.push({
          stratum,
          name: dist.name,
          centerX,
          centerZ,
          y: baseY + 0.035,
          width: dist.width,
          depth: dist.depth,
        });

        for (const item of dist.items) {
          const wx = centerX + item.localX;
          const wz = centerZ + item.localZ;
          const centerY = baseY + 0.055 + item.height / 2;
          const b: PlacedCityBuilding = {
            path: item.node.path,
            stratum,
            district: dist.name,
            position: new THREE.Vector3(wx, centerY, wz),
            baseY: baseY + 0.055,
            topY: baseY + 0.055 + item.height,
            halfWidth: item.halfWidth,
            height: item.height,
            radius: Math.max(0.46, Math.hypot(item.halfWidth, item.height * 0.48)),
          };
          buildings.push(b);

          // 向下游相连节点传播水平对齐偏好
          for (const edge of edges) {
            if (edge.from === item.node.path) {
              const prev = peerHintX.get(edge.to);
              peerHintX.set(edge.to, prev === undefined ? wx : (prev + wx) * 0.5);
            }
          }
        }
        cursorX += dist.width + districtGapX;
      }
      cursorZ += shelfD + districtGapZ;
    });

    maxTerraceW = Math.max(maxTerraceW, layerMaxW + 1.15);
    maxTerraceD = Math.max(maxTerraceD, totalDepth + 1.05);
  }

  // 所有存在的架构层共享规整对齐的悬浮琉璃台面宽度与进深，构成极具秩序感的立体沙盘
  for (const stratum of activeStrata) {
    const spec = STRATUM_SPECS[stratum];
    terraces.push({
      stratum,
      code: spec.code,
      title: spec.title,
      y: stratumYMap.get(stratum)!,
      width: maxTerraceW,
      depth: maxTerraceD,
      moduleCount: byStratum.get(stratum)?.length ?? 0,
    });
  }

  return { buildings, districts, terraces };
}

function roundedRectShape(width: number, depth: number, radius: number): THREE.Shape {
  const r = Math.min(radius, width * 0.45, depth * 0.45);
  const shape = new THREE.Shape();
  const left = -width / 2;
  const right = width / 2;
  const top = depth / 2;
  const bottom = -depth / 2;

  shape.moveTo(left + r, bottom);
  shape.lineTo(right - r, bottom);
  shape.quadraticCurveTo(right, bottom, right, bottom + r);
  shape.lineTo(right, top - r);
  shape.quadraticCurveTo(right, top, right - r, top);
  shape.lineTo(left + r, top);
  shape.quadraticCurveTo(left, top, left, top - r);
  shape.lineTo(left, bottom + r);
  shape.quadraticCurveTo(left, bottom, left + r, bottom);
  return shape;
}

export interface CityPaletteMaterials {
  terraceFill: THREE.MeshPhysicalMaterial;
  terraceRim: THREE.LineBasicMaterial;
  districtPad: THREE.MeshPhysicalMaterial;
  guideRail: THREE.LineBasicMaterial;
  pillarNeutral: THREE.MeshPhysicalMaterial;
  pillarFocus: THREE.MeshPhysicalMaterial;
  pillarHop1: THREE.MeshPhysicalMaterial;
  pillarHop2: THREE.MeshPhysicalMaterial;
  pillarDownstream: THREE.MeshPhysicalMaterial;
  crownUi: THREE.MeshPhysicalMaterial;
  crownApi: THREE.MeshPhysicalMaterial;
  crownService: THREE.MeshPhysicalMaterial;
  crownSecurity: THREE.MeshPhysicalMaterial;
  beaconHigh: THREE.MeshStandardMaterial;
  beaconMedium: THREE.MeshStandardMaterial;
  beaconHardened: THREE.MeshStandardMaterial;
}

export function createCityMaterials(): CityPaletteMaterials {
  const glass = () =>
    new THREE.MeshPhysicalMaterial({
      transparent: true,
      opacity: 0.34,
      roughness: 0.26,
      metalness: 0.06,
      clearcoat: 0.45,
      depthWrite: false,
    });

  const jade = (roughness = 0.3, metalness = 0.16, clearcoat = 0.38) =>
    new THREE.MeshPhysicalMaterial({
      roughness,
      metalness,
      clearcoat,
      clearcoatRoughness: 0.25,
    });

  return {
    terraceFill: glass(),
    terraceRim: new THREE.LineBasicMaterial({ transparent: true, opacity: 0.55 }),
    districtPad: new THREE.MeshPhysicalMaterial({
      transparent: true,
      opacity: 0.52,
      roughness: 0.42,
      metalness: 0.08,
    }),
    guideRail: new THREE.LineBasicMaterial({ transparent: true, opacity: 0.24 }),
    pillarNeutral: jade(0.34, 0.14, 0.32),
    pillarFocus: jade(0.2, 0.22, 0.56),
    pillarHop1: jade(0.24, 0.2, 0.45),
    pillarHop2: jade(0.26, 0.18, 0.42),
    pillarDownstream: jade(0.26, 0.18, 0.42),
    crownUi: jade(0.24, 0.24, 0.5),
    crownApi: jade(0.24, 0.28, 0.5),
    crownService: jade(0.24, 0.26, 0.5),
    crownSecurity: jade(0.24, 0.3, 0.5),
    beaconHigh: new THREE.MeshStandardMaterial({
      color: 0xe11d48,
      emissive: 0xe11d48,
      emissiveIntensity: 0.72,
      roughness: 0.25,
    }),
    beaconMedium: new THREE.MeshStandardMaterial({
      color: 0xd97706,
      emissive: 0xd97706,
      emissiveIntensity: 0.55,
      roughness: 0.28,
    }),
    beaconHardened: new THREE.MeshStandardMaterial({
      color: 0x10b981,
      emissive: 0x10b981,
      emissiveIntensity: 0.55,
      roughness: 0.28,
    }),
  };
}

/**
 * 构建四层悬浮琉璃台面、街区微浮雕底座与四角贯通导轨。
 */
export function buildStratumTerracesGroup(
  terraces: PlacedStratumTerrace[],
  districts: PlacedDistrictPad[],
  mats: CityPaletteMaterials,
  disposables: Array<{ dispose: () => void }>,
): THREE.Group {
  const group = new THREE.Group();

  for (const t of terraces) {
    const slabShape = roundedRectShape(t.width, t.depth, 0.36);
    const slabGeo = new THREE.ExtrudeGeometry(slabShape, {
      depth: 0.045,
      bevelEnabled: true,
      bevelSize: 0.012,
      bevelThickness: 0.012,
      bevelSegments: 2,
      curveSegments: 8,
    });
    slabGeo.rotateX(-Math.PI / 2);
    slabGeo.translate(0, t.y - 0.045, 0);
    disposables.push(slabGeo);

    const slabMesh = new THREE.Mesh(slabGeo, mats.terraceFill);
    slabMesh.renderOrder = 0;
    group.add(slabMesh);

    // 台面发光边框线
    const borderPts = slabShape.getPoints(12).map((p) => new THREE.Vector3(p.x, t.y + 0.008, -p.y));
    if (borderPts.length > 0) borderPts.push(borderPts[0].clone());
    const rimGeo = new THREE.BufferGeometry().setFromPoints(borderPts);
    disposables.push(rimGeo);
    group.add(new THREE.Line(rimGeo, mats.terraceRim));
  }

  // 子目录街区底座（District Pads）
  for (const d of districts) {
    const padShape = roundedRectShape(d.width - 0.1, d.depth - 0.1, 0.18);
    const padGeo = new THREE.ExtrudeGeometry(padShape, {
      depth: 0.026,
      bevelEnabled: false,
      curveSegments: 6,
    });
    padGeo.rotateX(-Math.PI / 2);
    padGeo.translate(d.centerX, d.y - 0.01, d.centerZ);
    disposables.push(padGeo);
    const padMesh = new THREE.Mesh(padGeo, mats.districtPad);
    group.add(padMesh);
  }

  // 若存在多层台面，在四角绘制纤细垂直空间贯通光轴
  if (terraces.length >= 2) {
    const topT = terraces[0];
    const botT = terraces[terraces.length - 1];
    const insetX = topT.width / 2 - 0.28;
    const insetZ = topT.depth / 2 - 0.28;
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const railGeo = new THREE.BufferGeometry().setFromPoints([
          new THREE.Vector3(sx * insetX, botT.y - 0.05, sz * insetZ),
          new THREE.Vector3(sx * insetX, topT.y + 0.18, sz * insetZ),
        ]);
        disposables.push(railGeo);
        group.add(new THREE.Line(railGeo, mats.guideRail));
      }
    }
  }

  return group;
}

/**
 * 构建单座立体代码晶柱建筑（基座 + 倒角玉质主塔 + 职责冠冕 + 安全/加固顶灯）。
 */
export function buildCityBuildingMesh(
  node: CityModuleNode,
  placed: PlacedCityBuilding,
  mats: CityPaletteMaterials,
  disposables: Array<{ dispose: () => void }>,
): THREE.Group {
  const building = new THREE.Group();
  building.position.set(placed.position.x, 0, placed.position.z);
  const w = placed.halfWidth * 2;
  const h = placed.height;

  const bodyMat =
    node.blastRole === 'focus' || node.isRagHit
      ? mats.pillarFocus
      : node.blastRole === 'hop1'
        ? mats.pillarHop1
        : node.blastRole === 'hop2'
          ? mats.pillarHop2
          : node.blastRole === 'downstream'
            ? mats.pillarDownstream
            : mats.pillarNeutral;

  const crownMat =
    node.layer === 'ui'
      ? mats.crownUi
      : node.layer === 'api'
        ? mats.crownApi
        : node.layer === 'security'
          ? mats.crownSecurity
          : mats.crownService;

  // 1. 稳固倒角建筑底盘（Plinth）
  const plinthShape = roundedRectShape(w * 1.16, w * 1.16, w * 0.24);
  const plinthGeo = new THREE.ExtrudeGeometry(plinthShape, {
    depth: 0.055,
    bevelEnabled: true,
    bevelSize: 0.01,
    bevelThickness: 0.01,
    bevelSegments: 2,
    curveSegments: 6,
  });
  plinthGeo.rotateX(-Math.PI / 2);
  plinthGeo.translate(0, placed.baseY, 0);
  disposables.push(plinthGeo);
  building.add(new THREE.Mesh(plinthGeo, crownMat));

  // 2. 主体圆角棱柱塔身（Tower Shaft）
  const shaftH = Math.max(0.24, h - 0.12);
  const shaftShape = roundedRectShape(w, w, w * 0.22);
  const shaftGeo = new THREE.ExtrudeGeometry(shaftShape, {
    depth: shaftH,
    bevelEnabled: true,
    bevelSize: 0.016,
    bevelThickness: 0.016,
    bevelSegments: 2,
    curveSegments: 8,
  });
  shaftGeo.rotateX(-Math.PI / 2);
  shaftGeo.translate(0, placed.baseY + 0.055, 0);
  disposables.push(shaftGeo);
  building.add(new THREE.Mesh(shaftGeo, bodyMat));

  // 3. 按架构职责定制微雕屋顶冠冕（Architectural Roof Crown）
  const roofBaseY = placed.baseY + 0.055 + shaftH;
  let crownGeo: THREE.BufferGeometry;
  if (node.layer === 'api') {
    // 接口网关：双层收分信标台
    crownGeo = new THREE.CylinderGeometry(w * 0.28, w * 0.46, 0.11, 6);
    crownGeo.translate(0, roofBaseY + 0.055, 0);
  } else if (node.layer === 'security') {
    // 安全护栏：四棱护盾尖顶
    crownGeo = new THREE.ConeGeometry(w * 0.42, 0.15, 4);
    crownGeo.rotateY(Math.PI / 4);
    crownGeo.translate(0, roofBaseY + 0.075, 0);
  } else if (node.layer === 'ui') {
    // 交互视图：悬浮通透天窗顶板
    const capShape = roundedRectShape(w * 0.82, w * 0.82, w * 0.16);
    crownGeo = new THREE.ExtrudeGeometry(capShape, { depth: 0.045, bevelEnabled: false });
    crownGeo.rotateX(-Math.PI / 2);
    crownGeo.translate(0, roofBaseY + 0.015, 0);
  } else {
    // 领域服务/测试：八角算力晶冠
    crownGeo = new THREE.CylinderGeometry(w * 0.34, w * 0.4, 0.085, 8);
    crownGeo.translate(0, roofBaseY + 0.042, 0);
  }
  disposables.push(crownGeo);
  building.add(new THREE.Mesh(crownGeo, crownMat));

  // 4. 风险或安全加固顶冠灯塔球（Beacon Orb）
  if (node.isHardened || node.riskSeverity === 'high' || node.riskSeverity === 'medium') {
    const beaconGeo = new THREE.SphereGeometry(node.riskSeverity === 'high' ? 0.078 : 0.062, 14, 10);
    beaconGeo.translate(0, roofBaseY + 0.19, 0);
    disposables.push(beaconGeo);
    const bMat = node.isHardened
      ? mats.beaconHardened
      : node.riskSeverity === 'high'
        ? mats.beaconHigh
        : mats.beaconMedium;
    building.add(new THREE.Mesh(beaconGeo, bMat));
  }

  // 5. 靶心焦点模块专属双环地面光环
  if (node.blastRole === 'focus') {
    const ringGeo = new THREE.RingGeometry(w * 0.72, w * 0.84, 32);
    ringGeo.rotateX(-Math.PI / 2);
    ringGeo.translate(0, placed.baseY + 0.008, 0);
    disposables.push(ringGeo);
    building.add(new THREE.Mesh(ringGeo, mats.pillarFocus));
  }

  return building;
}

/**
 * 构建跨层 S 型光纤流束曲线（区分同层弧线、正向跨层垂直穿透与逆向违规依赖外拱弧线）。
 */
export function buildStratifiedStreamCurve(
  source: PlacedCityBuilding,
  target: PlacedCityBuilding,
  isReverse: boolean,
): THREE.CubicBezierCurve3 {
  const sameLayer = source.stratum === target.stratum;
  const goingDown = target.position.y < source.position.y;

  if (sameLayer) {
    const start = new THREE.Vector3(source.position.x, source.topY + 0.04, source.position.z);
    const end = new THREE.Vector3(target.position.x, target.topY + 0.04, target.position.z);
    const dist = start.distanceTo(end);
    const lift = Math.min(0.85, 0.28 + dist * 0.16);
    const mid1 = start.clone().lerp(end, 0.32);
    const mid2 = start.clone().lerp(end, 0.68);
    mid1.y += lift;
    mid2.y += lift;
    return new THREE.CubicBezierCurve3(start, mid1, mid2, end);
  }

  if (isReverse || !goingDown) {
    // 跨层逆向依赖：从下层建筑顶部向侧面大幅拱起回流到上层，视觉上一眼识破逆向耦合
    const start = new THREE.Vector3(source.position.x, source.topY + 0.05, source.position.z);
    const end = new THREE.Vector3(target.position.x, target.baseY, target.position.z);
    const sideSign = source.position.x >= 0 ? 1 : -1;
    const archOut = 0.75;
    const c1 = start.clone().lerp(end, 0.3);
    const c2 = start.clone().lerp(end, 0.7);
    c1.x += sideSign * archOut;
    c2.x += sideSign * archOut;
    c1.z += 0.45;
    c2.z += 0.45;
    return new THREE.CubicBezierCurve3(start, c1, c2, end);
  }

  // 标准正向跨层调用：从上层建筑底盘平滑垂直下潜至下层建筑顶冠
  const start = new THREE.Vector3(source.position.x, source.baseY, source.position.z);
  const end = new THREE.Vector3(target.position.x, target.topY + 0.05, target.position.z);
  const dy = Math.abs(start.y - end.y);
  const c1 = new THREE.Vector3(start.x, start.y - dy * 0.42, start.z);
  const c2 = new THREE.Vector3(end.x, end.y + dy * 0.42, end.z);
  return new THREE.CubicBezierCurve3(start, c1, c2, end);
}

/**
 * 支持按边角色（正向环境 / 爆炸半径 1-Hop 琥珀 / 2-Hop 晴空蓝 / 跨层逆向朱砂告警）着色的流光光纤网格。
 */
export function buildStratifiedStreams(
  links: CityEdgeInput[],
  buildings: PlacedCityBuilding[],
  palette: {
    line: THREE.Color;
    accent: THREE.Color;
    pulse: THREE.Color;
    glint: THREE.Color;
    amber: THREE.Color;
    reverse: THREE.Color;
  },
) {
  const byPath = new Map(buildings.map((b) => [b.path, b]));
  const positions: number[] = [];
  const tangents: number[] = [];
  const params: number[] = [];
  const roles: number[] = [];
  const indices: number[] = [];

  links.forEach((link, index) => {
    const source = byPath.get(link.from);
    const target = byPath.get(link.to);
    if (!source || !target || source === target) return;
    const isRev = Boolean(link.isReverseLayer || link.role === 'reverse');
    const curve = buildStratifiedStreamCurve(source, target, isRev);
    const length = curve.getLength();
    const samples = Math.max(28, Math.ceil(length * 9));
    const offset = positions.length / 3;
    const roleCode = isRev
      ? 3
      : link.role === 'hop1'
        ? 1
        : link.role === 'hop2' || link.role === 'downstream'
          ? 2
          : 0;

    for (let step = 0; step <= samples; step++) {
      const t = step / samples;
      const pos = curve.getPointAt(t);
      const tan = curve.getTangentAt(t);
      for (const side of [-1, 1]) {
        positions.push(...pos.toArray());
        tangents.push(...tan.toArray());
        params.push(t, side, index, length);
        roles.push(roleCode);
      }
      if (step > 0) {
        const next = offset + step * 2;
        indices.push(next - 2, next - 1, next, next - 1, next + 1, next);
      }
    }
  });

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('tangentAlong', new THREE.Float32BufferAttribute(tangents, 3));
  geometry.setAttribute('strand', new THREE.Float32BufferAttribute(params, 4));
  geometry.setAttribute('edgeRole', new THREE.Float32BufferAttribute(roles, 1));
  geometry.setIndex(indices);

  const uniforms = {
    screenSize: { value: new THREE.Vector2(1, 1) },
    clock: { value: 0 },
    moving: { value: 0 },
    selected: { value: -1 },
    ambient: { value: Math.max(0.32, 0.85 / Math.sqrt(Math.max(1, links.length / 8))) },
    lineColor: { value: palette.line },
    accentColor: { value: palette.accent },
    pulseColor: { value: palette.pulse },
    glintColor: { value: palette.glint },
    amberColor: { value: palette.amber },
    reverseColor: { value: palette.reverse },
  };

  const material = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    forceSinglePass: true,
    vertexShader: `
      attribute vec3 tangentAlong;
      attribute vec4 strand;
      attribute float edgeRole;
      uniform vec2 screenSize;
      uniform float selected;
      varying vec4 path;
      varying float focus;
      varying float vRole;
      void main() {
        vec4 head = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        vec4 next = projectionMatrix * modelViewMatrix * vec4(position + 0.02 * tangentAlong, 1.0);
        vec2 tangent = (next.xy / next.w - head.xy / head.w) * screenSize;
        vec2 normal = vec2(-tangent.y, tangent.x) / max(length(tangent), 0.00001);
        float isSel = 1.0 - step(0.25, abs(selected - strand.z));
        float isImportant = step(0.5, edgeRole);
        focus = max(isSel, isImportant * 0.72);
        vRole = edgeRole;
        float px = strand.y * mix(6.5, 11.5, focus);
        head.xy += normal * px * 2.0 / screenSize * head.w;
        path = vec4(strand.x, px, strand.z, strand.w);
        gl_Position = head;
      }`,
    fragmentShader: `
      uniform float clock, moving, ambient;
      uniform vec3 lineColor, accentColor, pulseColor, glintColor, amberColor, reverseColor;
      varying vec4 path;
      varying float focus;
      varying float vRole;
      void main() {
        float lateral = abs(path.y);
        float beat = fract(clock * 1.28 / max(path.w, 1.8) + fract(0.37 + path.z * 0.618));
        float tail = fract(beat - path.x + 1.0);
        float wave = exp(-tail * mix(11.0, 8.5, focus)) * smoothstep(0.0, 0.02, tail) * moving;
        float core = exp(-lateral * lateral / (0.85 + focus * 1.7 + wave * 1.2));
        float fog = exp(-lateral / (1.8 + wave * 1.4 + focus * 0.8));
        float alpha = (core * (0.72 + 0.24 * focus) + fog * (0.06 + wave * 0.48)) * (mix(ambient, 0.96, focus) + wave * 0.28);

        vec3 roleTint = vRole > 2.5
          ? reverseColor
          : vRole > 0.5 && vRole < 1.5
            ? amberColor
            : mix(lineColor, accentColor, focus);

        vec3 light = mix(roleTint, pulseColor, clamp(wave * 1.2, 0.0, 1.0));
        float bead = (tail - 0.03) * 46.0;
        light = mix(light, glintColor, moving * exp(-bead * bead - lateral * lateral * 1.6) * 0.85);
        if (alpha < 0.012) discard;
        gl_FragColor = vec4(light, min(alpha, 1.0));
        #include <colorspace_fragment>
      }`,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 2;
  geometry.computeBoundingBox();

  return {
    mesh,
    uniforms,
    bounds: geometry.boundingBox!,
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}
