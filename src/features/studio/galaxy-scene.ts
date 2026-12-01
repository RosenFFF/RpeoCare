import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { depthDust, studioReflection } from './architecture-light';
import type { MapLayer } from './architecture-map-model';
import {
  buildCityBuildingMesh,
  buildStratifiedStreams,
  buildStratumTerracesGroup,
  computeStratifiedCityLayout,
  createCityMaterials,
  type CityEdgeInput,
  type CityModuleNode,
  type PlacedCityBuilding,
  type PlacedStratumTerrace,
} from './stratified-city-engine';

export interface GalaxyModuleInput extends CityModuleNode {
  layer: MapLayer;
}

export type GalaxyEdgeInput = CityEdgeInput;
export type GalaxySceneController = ReturnType<typeof createCodeGalaxyScene>;

export function createCodeGalaxyScene(
  host: HTMLDivElement,
  labels: () => Map<string, HTMLButtonElement>,
  select: (path: string) => void,
  failure: () => void,
  hover: (path: string | null) => void,
  stratumLabels?: () => Map<number, HTMLElement>,
  onStrataChange?: (terraces: PlacedStratumTerrace[]) => void,
) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
  renderer.setClearColor(0, 0);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  const canvas = renderer.domElement;
  canvas.setAttribute('aria-hidden', 'true');
  host.prepend(canvas);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(34, 1, 0.05, 140);
  const environment = studioReflection(renderer);
  scene.environment = environment.texture;
  scene.environmentIntensity = 0.76;

  const key = new THREE.DirectionalLight(0xffffff, 1.9);
  const rim = new THREE.DirectionalLight(0xffffff, 1.65);
  key.position.set(-4.6, 7.8, 6.2);
  rim.position.set(5.2, 2.4, -4.4);
  const fill = new THREE.HemisphereLight(0xffffff, 0xffffff, 0.76);
  scene.add(key, rim, fill);

  const cityMats = createCityMaterials();
  const streamColors = {
    line: new THREE.Color(),
    accent: new THREE.Color(),
    pulse: new THREE.Color(),
    glint: new THREE.Color(),
    amber: new THREE.Color(0xd97706),
    reverse: new THREE.Color(0xe11d48),
  };

  const dust = depthDust();
  scene.add(dust.mesh);

  // 选中/悬停模块体积柔光光晕
  const haloCanvas = document.createElement('canvas');
  haloCanvas.width = haloCanvas.height = 96;
  const ink = haloCanvas.getContext('2d')!;
  const fade = ink.createRadialGradient(48, 48, 0, 48, 48, 48);
  fade.addColorStop(0, '#ffffff');
  fade.addColorStop(0.4, 'rgba(255,255,255,0.36)');
  fade.addColorStop(1, 'rgba(255,255,255,0)');
  ink.fillStyle = fade;
  ink.fillRect(0, 0, 96, 96);
  const haloTexture = new THREE.CanvasTexture(haloCanvas);
  const haloMaterial = new THREE.SpriteMaterial({
    map: haloTexture,
    transparent: true,
    opacity: 0.22,
    depthWrite: false,
    toneMapped: false,
  });
  const halo = new THREE.Sprite(haloMaterial);
  halo.visible = false;
  scene.add(halo);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.12;
  controls.enablePan = true;
  controls.screenSpacePanning = true;
  controls.rotateSpeed = 0.58;
  controls.zoomSpeed = 0.85;
  controls.minDistance = 2.2;
  controls.maxPolarAngle = Math.PI * 0.78;
  controls.minPolarAngle = Math.PI * 0.12;

  const home = new THREE.Vector3(0, 1.8, 12.5);
  const look = new THREE.Vector3();
  camera.position.copy(home);

  const hitGeometry = new THREE.CylinderGeometry(0.68, 0.72, 1.15, 10);
  const hitMaterial = new THREE.MeshBasicMaterial({ visible: false });
  const worldGroup = new THREE.Group();
  scene.add(worldGroup);

  let hitBoxes: THREE.Mesh[] = [];
  let placed: PlacedCityBuilding[] = [];
  let terraces: PlacedStratumTerrace[] = [];
  let disposables: Array<{ dispose: () => void }> = [];
  let nodes: GalaxyModuleInput[] = [];
  let edges: GalaxyEdgeInput[] = [];
  let sceneKey = '';
  let activePath = '';
  let hovered: string | null = null;
  let source: string | undefined;
  let target: string | undefined;
  let streams: ReturnType<typeof buildStratifiedStreams> | null = null;
  let width = 1;
  let height = 1;
  let portrait = false;
  let visible = true;
  let disposed = false;
  let moving = false;
  let frameId = 0;
  let lastDraw = 0;
  let dirty = true;
  let anchorDirty = true;

  function schedule() {
    if (!disposed && visible && !document.hidden && !frameId) {
      frameId = requestAnimationFrame(draw);
    }
  }

  function invalidate() {
    dirty = anchorDirty = true;
    schedule();
  }

  function clearDisposables() {
    for (const item of disposables) item.dispose();
    disposables = [];
  }

  function applyTheme() {
    const style = getComputedStyle(host);
    const token = (name: string, fallback = '#2f7074') =>
      new THREE.Color(style.getPropertyValue(name).trim() || fallback);
    const dark = document.documentElement.dataset.theme === 'dark';

    const accent = token('--accent');
    const strong = token('--accent-strong');
    const surface = token('--surface', dark ? '#1d2526' : '#ffffff');
    const inkColor = token('--ink', dark ? '#eef2f1' : '#1c2729');
    const line = token('--line', dark ? '#3a4544' : '#d5dad6');
    const front = token('--art-front', '#91aaa6');
    const side = token('--art-side', '#5e7e7a');
    const dataBlue = token('--data-blue', '#336bb0');
    const dataAmber = token('--data-amber', '#d97706');
    const dataRose = token('--data-rose', '#e11d48');

    // 四层悬浮琉璃台面与街区岛屿配色
    cityMats.terraceFill.color.copy(dark ? surface : new THREE.Color('#ffffff')).lerp(accent, dark ? 0.16 : 0.08);
    cityMats.terraceFill.opacity = dark ? 0.42 : 0.56;
    cityMats.terraceRim.color.copy(accent).lerp(line, 0.45);
    cityMats.districtPad.color.copy(dark ? side : front).lerp(surface, dark ? 0.48 : 0.65);
    cityMats.guideRail.color.copy(accent);

    // 建筑塔身状态材质（常态温润青白玉 / 靶心亮翡翠 / 1-Hop 琥珀 / 2-Hop 晴空蓝）
    cityMats.pillarNeutral.color.copy(dark ? new THREE.Color('#2c3d3f') : new THREE.Color('#dce6e4'));
    cityMats.pillarFocus.color.copy(accent);
    cityMats.pillarFocus.emissive.copy(accent).multiplyScalar(dark ? 0.28 : 0.14);
    cityMats.pillarHop1.color.copy(dataAmber);
    cityMats.pillarHop1.emissive.copy(dataAmber).multiplyScalar(dark ? 0.26 : 0.12);
    cityMats.pillarHop2.color.copy(dataBlue);
    cityMats.pillarHop2.emissive.copy(dataBlue).multiplyScalar(dark ? 0.2 : 0.08);
    cityMats.pillarDownstream.color.copy(strong);

    // 四类职责屋顶冠冕色阶
    cityMats.crownUi.color.copy(accent);
    cityMats.crownApi.color.copy(dataBlue);
    cityMats.crownService.color.copy(strong);
    cityMats.crownSecurity.color.copy(dataRose);

    // 光纤流束调色盘
    streamColors.line.copy(token('--muted', '#6b7778'));
    streamColors.accent.copy(accent);
    streamColors.pulse.copy(strong);
    streamColors.glint.copy(dark ? inkColor : surface);
    streamColors.amber.copy(dataAmber);
    streamColors.reverse.copy(dataRose);

    rim.color.copy(front);
    fill.color.copy(dark ? inkColor : surface);
    fill.groundColor.copy(side);
    haloMaterial.color.copy(accent);
    dust.mesh.material.color.copy(token('--subtle', '#6b7778'));
    renderer.toneMappingExposure = dark ? 0.98 : 1.04;
    invalidate();
  }

  function resetCamera() {
    camera.position.copy(home);
    controls.target.copy(look);
    controls.update();
    invalidate();
  }

  function frameHome(reset: boolean) {
    if (!placed.length) return;
    const box = new THREE.Box3();
    for (const b of placed) {
      box.expandByPoint(new THREE.Vector3(b.position.x + b.halfWidth + 0.5, b.topY + 0.35, b.position.z + b.halfWidth + 0.5));
      box.expandByPoint(new THREE.Vector3(b.position.x - b.halfWidth - 0.5, b.baseY - 0.25, b.position.z - b.halfWidth - 0.5));
    }
    for (const t of terraces) {
      box.expandByPoint(new THREE.Vector3(t.width / 2 + 0.3, t.y + 0.1, t.depth / 2 + 0.3));
      box.expandByPoint(new THREE.Vector3(-t.width / 2 - 0.3, t.y - 0.1, -t.depth / 2 - 0.3));
    }
    if (streams && !streams.bounds.isEmpty()) box.union(streams.bounds);

    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const fovRad = THREE.MathUtils.degToRad(camera.fov / 2);
    const fitH = (size.y * 0.58) / Math.tan(fovRad);
    const fitW = (size.x * 0.58) / (Math.tan(fovRad) * Math.max(0.55, camera.aspect));
    const dist = Math.max(5.2, Math.max(fitH, fitW) + size.z * 0.62);

    look.copy(center);
    // 采用极具立体沙盘纵深感的微俯视等轴测机位（俯角约 24°，水平微偏 -16°）
    const elev = 0.38;
    const azim = -0.26;
    home.set(
      look.x + Math.sin(azim) * Math.cos(elev) * dist,
      look.y + Math.sin(elev) * dist,
      look.z + Math.cos(azim) * Math.cos(elev) * dist,
    );
    controls.maxDistance = Math.max(18, dist * 2.6);
    if (reset) resetCamera();
  }

  function syncHighlight() {
    const file =
      placed.find((b) => b.path === (hovered || activePath)) ??
      placed.find((b) => b.path === source);
    halo.visible = Boolean(file);
    if (file) {
      halo.position.copy(file.position);
      halo.scale.setScalar(2.9 * file.radius);
    }
    if (streams) {
      streams.uniforms.selected.value = edges.findIndex(
        (edge) => edge.from === source && edge.to === target,
      );
    }
    invalidate();
  }

  function rebuild(reset: boolean) {
    if (streams) {
      scene.remove(streams.mesh);
      streams.dispose();
      streams = null;
    }
    worldGroup.clear();
    clearDisposables();
    hitBoxes = [];

    const layout = computeStratifiedCityLayout(nodes, edges, portrait);
    placed = layout.buildings;
    terraces = layout.terraces;
    onStrataChange?.(terraces);

    if (terraces.length > 0) {
      worldGroup.add(buildStratumTerracesGroup(terraces, layout.districts, cityMats, disposables));
    }

    const lookup = new Map(nodes.map((n) => [n.path, n]));
    for (const b of placed) {
      const node = lookup.get(b.path);
      if (!node) continue;
      const buildingMesh = buildCityBuildingMesh(node, b, cityMats, disposables);
      const hit = new THREE.Mesh(hitGeometry, hitMaterial);
      hit.position.copy(b.position);
      hit.scale.set(b.halfWidth * 2.4, Math.max(0.65, b.height * 1.15), b.halfWidth * 2.4);
      hit.userData.path = b.path;
      hitBoxes.push(hit);
      worldGroup.add(buildingMesh, hit);
    }

    if (edges.length > 0) {
      streams = buildStratifiedStreams(edges, placed, streamColors);
      streams.uniforms.screenSize.value.set(width, height);
      streams.uniforms.moving.value = Number(moving);
      scene.add(streams.mesh);
    }

    frameHome(reset);
    syncHighlight();
  }

  function resize() {
    const nextWidth = host.clientWidth;
    const nextHeight = host.clientHeight;
    if (!nextWidth || !nextHeight) return;
    const atHome = camera.position.distanceToSquared(home) < 0.01;
    width = nextWidth;
    height = nextHeight;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    streams?.uniforms.screenSize.value.set(width, height);
    const nextPortrait = width / height < 0.92;
    if (portrait !== nextPortrait) {
      portrait = nextPortrait;
      rebuild(true);
    } else {
      frameHome(atHome);
    }
    invalidate();
  }

  const anchor = new THREE.Vector3();
  function placeLabels() {
    const claimed: { x: number; y: number; half: number }[] = [];
    const buttons = labels();
    const priority = (path: string) =>
      path === hovered || path === activePath ? 3 : path === source || path === target ? 2 : 0;

    // 1. 放置四层琉璃台面左侧空间层标（L1 UI ~ L4 CORE）
    const sMap = stratumLabels?.();
    if (sMap) {
      for (const t of terraces) {
        const badgeEl = sMap.get(t.stratum);
        if (!badgeEl) continue;
        anchor.set(-t.width / 2 - 0.16, t.y + 0.08, t.depth * 0.24).project(camera);
        const vis = anchor.z > -1 && anchor.z < 1 && Math.abs(anchor.x) < 1.08 && Math.abs(anchor.y) < 1.05;
        badgeEl.style.visibility = vis ? '' : 'hidden';
        if (vis) {
          const sx = THREE.MathUtils.clamp((anchor.x + 1) * width / 2, 46, width - 54);
          const sy = THREE.MathUtils.clamp((1 - anchor.y) * height / 2, 24, height - 24);
          badgeEl.style.left = `${Math.round(sx)}px`;
          badgeEl.style.top = `${Math.round(sy)}px`;
        }
      }
    }

    // 2. 放置模块晶柱锚定标签（带碰撞避让）
    for (const file of [...placed].sort((l, r) => priority(r.path) - priority(l.path))) {
      const btn = buttons.get(file.path);
      if (!btn) continue;
      anchor.set(file.position.x, file.baseY - 0.04, file.position.z).project(camera);
      const isVisible =
        anchor.z > -1 && anchor.z < 1 && Math.abs(anchor.x) < 1.02 && Math.abs(anchor.y) < 1.01;
      if (!isVisible && document.activeElement === btn) {
        btn.blur();
      }
      btn.style.visibility = isVisible ? '' : 'hidden';
      btn.tabIndex = isVisible ? 0 : -1;
      if (!isVisible) continue;

      const half = Math.min(width / 2 - 8, Math.max(22, btn.offsetWidth / 2));
      const x = THREE.MathUtils.clamp((anchor.x + 1) * width / 2, half + 8, width - half - 8);
      const baseline = (1 - anchor.y) * height / 2 + 8;
      const candidates = [0, 22, -24, 44, -46].map((offset) =>
        THREE.MathUtils.clamp(baseline + offset, 36, height - 24),
      );
      const y =
        candidates.find((cand) =>
          claimed.every(
            (other) => Math.abs(x - other.x) > half + other.half + 3 || Math.abs(cand - other.y) > 20,
          ),
        ) ?? candidates[0];
      btn.style.left = `${Math.round(x)}px`;
      btn.style.top = `${Math.round(y)}px`;
      claimed.push({ x, y, half });
    }
  }

  function draw(now: number) {
    frameId = 0;
    if (disposed || !visible || document.hidden) {
      lastDraw = 0;
      return;
    }
    const animate = moving && Boolean(streams);
    if (animate && !dirty && now - lastDraw < 1000 / 40 - 1) {
      schedule();
      return;
    }
    const changed = controls.update();
    if (animate && streams) {
      streams.uniforms.clock.value += lastDraw ? Math.min(0.1, (now - lastDraw) / 1000) : 0;
    }
    if (dirty || animate || changed) renderer.render(scene, camera);
    if (anchorDirty || changed) placeLabels();
    dirty = anchorDirty = false;
    lastDraw = now;
    if (animate || changed) schedule();
  }

  const pointer = new THREE.Vector2();
  const ray = new THREE.Raycaster();
  const down = new THREE.Vector2();

  function pick(event: PointerEvent) {
    const bounds = canvas.getBoundingClientRect();
    pointer.set(
      ((event.clientX - bounds.left) / width) * 2 - 1,
      1 - ((event.clientY - bounds.top) / height) * 2,
    );
    ray.setFromCamera(pointer, camera);
    return (ray.intersectObjects(hitBoxes, false)[0]?.object.userData.path as string | undefined) ?? null;
  }

  let dragged = false;
  let downId = -1;
  const press = (event: PointerEvent) => {
    if (event.isPrimary) {
      down.set(event.clientX, event.clientY);
      downId = event.pointerId;
      dragged = false;
    } else {
      dragged = true;
    }
  };
  const release = (event: PointerEvent) => {
    if (
      event.pointerId === downId &&
      !dragged &&
      Math.hypot(event.clientX - down.x, event.clientY - down.y) < 5
    ) {
      const path = pick(event);
      if (path) select(path);
    }
    downId = -1;
  };
  function setHover(path: string | null) {
    if (hovered !== path) {
      hovered = path;
      canvas.style.cursor = path ? 'pointer' : 'grab';
      syncHighlight();
    }
  }
  const motion = (event: PointerEvent) => {
    if (event.buttons) {
      if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5) dragged = true;
      return;
    }
    if (event.pointerType !== 'mouse') return;
    const path = pick(event);
    if (path !== hovered) {
      setHover(path);
      hover(path);
    }
  };
  const leave = () => {
    if (hovered) {
      setHover(null);
      hover(null);
    }
  };
  const lost = () => {
    failure();
  };
  const resume = () => {
    lastDraw = 0;
    invalidate();
  };

  controls.addEventListener('change', invalidate);
  canvas.addEventListener('pointerdown', press);
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointermove', motion);
  canvas.addEventListener('pointerleave', leave);
  canvas.addEventListener('webglcontextlost', lost);
  const sizes = new ResizeObserver(resize);
  sizes.observe(host);
  const visibility = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    resume();
  });
  visibility.observe(host);
  const appearance = new MutationObserver(applyTheme);
  appearance.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
  document.addEventListener('visibilitychange', resume);
  applyTheme();
  resize();

  return {
    invalidate,
    resetCamera,
    setExternalHover: setHover,
    updateData(nextNodes: GalaxyModuleInput[], nextEdges: GalaxyEdgeInput[], active: string) {
      nodes = nextNodes;
      edges = nextEdges;
      activePath = active;
      const nextKey = JSON.stringify([
        nodes.map((n) => [n.path, n.layer, n.degree, n.blastRole, n.riskSeverity, n.isHardened, n.isRagHit]),
        edges.map((e) => [e.from, e.to, e.role, e.isReverseLayer]),
      ]);
      if (nextKey !== sceneKey) {
        const firstBuild = sceneKey.length === 0;
        sceneKey = nextKey;
        rebuild(firstBuild || placed.length !== nextNodes.length);
      } else {
        syncHighlight();
      }
    },
    setInspectedEdge(from?: string, to?: string) {
      source = from;
      target = to;
      syncHighlight();
    },
    setSimulating(active: boolean) {
      moving = active;
      if (streams) streams.uniforms.moving.value = Number(active);
      lastDraw = 0;
      invalidate();
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(frameId);
      sizes.disconnect();
      visibility.disconnect();
      appearance.disconnect();
      document.removeEventListener('visibilitychange', resume);
      controls.removeEventListener('change', invalidate);
      controls.dispose();
      canvas.removeEventListener('pointerdown', press);
      canvas.removeEventListener('pointerup', release);
      canvas.removeEventListener('pointermove', motion);
      canvas.removeEventListener('pointerleave', leave);
      canvas.removeEventListener('webglcontextlost', lost);
      clearDisposables();
      Object.values(cityMats).forEach((m) => m.dispose());
      streams?.dispose();
      haloMaterial.dispose();
      haloTexture.dispose();
      hitGeometry.dispose();
      hitMaterial.dispose();
      dust.dispose();
      environment.dispose();
      renderer.dispose();
      canvas.remove();
    },
  };
}
