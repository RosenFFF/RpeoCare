import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as THREE from 'three';
import {
  buildCityBuildingMesh,
  buildStratifiedStreamCurve,
  computeStratifiedCityLayout,
  createCityMaterials,
  type CityEdgeInput,
  type CityModuleNode,
} from '../../src/features/studio/stratified-city-engine';

test('分层街区沙盘将四层架构严格映射至递减海拔并按体量/核心度编码晶柱尺寸', () => {
  const nodes: CityModuleNode[] = [
    {
      id: 'src/features/TaskBoard.tsx',
      path: 'src/features/TaskBoard.tsx',
      shortLabel: 'TaskBoard.tsx',
      layer: 'ui',
      lines: 180,
      sizeBytes: 5200,
      degree: 1,
      riskSeverity: 'clean',
      isHardened: false,
      isRagHit: false,
      blastRole: 'neutral',
    },
    {
      id: 'src/app/api/tasks/route.ts',
      path: 'src/app/api/tasks/route.ts',
      shortLabel: 'tasks/route.ts',
      layer: 'api',
      lines: 95,
      sizeBytes: 2800,
      degree: 3,
      riskSeverity: 'medium',
      issueCount: 1,
      isHardened: false,
      isRagHit: false,
      blastRole: 'hop1',
    },
    {
      id: 'src/services/task-service.ts',
      path: 'src/services/task-service.ts',
      shortLabel: 'task-service.ts',
      layer: 'service',
      lines: 620,
      sizeBytes: 18500,
      degree: 6,
      riskSeverity: 'clean',
      isHardened: false,
      isRagHit: false,
      blastRole: 'focus',
    },
    {
      id: 'src/lib/security.ts',
      path: 'src/lib/security.ts',
      shortLabel: 'security.ts',
      layer: 'security',
      lines: 42,
      sizeBytes: 1200,
      degree: 2,
      riskSeverity: 'high',
      issueCount: 2,
      isHardened: false,
      isRagHit: false,
      blastRole: 'downstream',
    },
  ];

  const edges: CityEdgeInput[] = [
    { from: 'src/features/TaskBoard.tsx', to: 'src/app/api/tasks/route.ts', role: 'hop2' },
    { from: 'src/app/api/tasks/route.ts', to: 'src/services/task-service.ts', role: 'hop1' },
    { from: 'src/services/task-service.ts', to: 'src/lib/security.ts', role: 'downstream' },
  ];

  const layout = computeStratifiedCityLayout(nodes, edges, false);
  assert.equal(layout.terraces.length, 4);
  assert.equal(layout.buildings.length, 4);

  const byPath = new Map(layout.buildings.map((b) => [b.path, b]));
  const uiB = byPath.get('src/features/TaskBoard.tsx')!;
  const apiB = byPath.get('src/app/api/tasks/route.ts')!;
  const svcB = byPath.get('src/services/task-service.ts')!;
  const secB = byPath.get('src/lib/security.ts')!;

  // 垂直海拔严格遵循 L1 UI > L2 API > L3 Service > L4 Security
  assert.ok(uiB.baseY > apiB.baseY, 'UI 层海拔应高于 API 层');
  assert.ok(apiB.baseY > svcB.baseY, 'API 层海拔应高于 Service 层');
  assert.ok(svcB.baseY > secB.baseY, 'Service 层海拔应高于 Security 基座层');

  // 620 行、度数 6 的核心服务模块应当比 42 行、度数 2 的小模块更高且更宽
  assert.ok(svcB.height > secB.height, '高行数模块晶柱应更高');
  assert.ok(svcB.halfWidth > uiB.halfWidth, '高度数枢纽晶柱底面应更宽');

  // 正向与逆向跨层流光曲线均准确连接建筑上下锚点
  const forwardCurve = buildStratifiedStreamCurve(apiB, svcB, false);
  assert.ok(Math.abs(forwardCurve.getPoint(0).y - apiB.baseY) < 0.01);
  assert.ok(Math.abs(forwardCurve.getPoint(1).y - (svcB.topY + 0.05)) < 0.01);

  const reverseCurve = buildStratifiedStreamCurve(secB, apiB, true);
  assert.ok(Math.abs(reverseCurve.getPoint(0).y - (secB.topY + 0.05)) < 0.01);
  assert.ok(Math.abs(reverseCurve.getPoint(1).y - apiB.baseY) < 0.01);
});

test('大规模 60 模块仓库按街区分岛排布且同层建筑零碰撞重叠', () => {
  const layers = ['ui', 'api', 'service', 'security', 'test', 'support'] as const;
  const districts = ['features/auth', 'features/board', 'app/api', 'server/core', 'server/db', 'shared/utils'];
  const nodes: CityModuleNode[] = Array.from({ length: 60 }, (_, idx) => ({
    id: `src/${districts[idx % districts.length]}/mod-${idx}.ts`,
    path: `src/${districts[idx % districts.length]}/mod-${idx}.ts`,
    shortLabel: `mod-${idx}.ts`,
    layer: layers[idx % layers.length],
    lines: 40 + (idx * 17) % 400,
    sizeBytes: 1500 + idx * 120,
    degree: idx % 5,
    riskSeverity: 'clean',
    isHardened: false,
    isRagHit: false,
    blastRole: 'neutral',
  }));

  const layout = computeStratifiedCityLayout(nodes, [], false);
  assert.equal(layout.buildings.length, 60);
  assert.ok(layout.districts.length >= 6);

  for (let i = 0; i < layout.buildings.length; i++) {
    for (let j = i + 1; j < layout.buildings.length; j++) {
      const a = layout.buildings[i];
      const b = layout.buildings[j];
      if (a.stratum !== b.stratum) continue;
      const distXZ = Math.hypot(a.position.x - b.position.x, a.position.z - b.position.z);
      assert.ok(
        distXZ > a.halfWidth + b.halfWidth,
        `同层晶柱不应发生几何穿插: ${a.path} vs ${b.path} (dist=${distXZ})`,
      );
    }
  }

  // 验证 3D Mesh 世界空间包围盒中心与布局坐标严格一致，杜绝叠在局部原点
  const mats = createCityMaterials();
  const disposables: Array<{ dispose: () => void }> = [];
  const sampleBuildings = layout.buildings.slice(0, 6);
  for (const b of sampleBuildings) {
    const n = nodes.find((item) => item.path === b.path)!;
    const meshGroup = buildCityBuildingMesh(n, b, mats, disposables);
    meshGroup.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(meshGroup);
    const center = box.getCenter(new THREE.Vector3());
    assert.ok(Math.abs(center.x - b.position.x) < 0.02, '建筑 Mesh X 坐标应与布局点对齐');
    assert.ok(Math.abs(center.z - b.position.z) < 0.02, '建筑 Mesh Z 坐标应与布局点对齐');
  }
  disposables.forEach((d) => d.dispose());
  Object.values(mats).forEach((m) => m.dispose());
});
