/**
 * 桌宠悬浮坐标管理与智能自适应环形/扇形菜单几何布局引擎。
 * 根据桌宠所处屏幕区域自动选择：
 * 1. 中央开阔区：360° 满环卫星阵列；
 * 2. 贴边区：广角连续安全圆弧扇形；
 * 3. 角落紧致区：错落双弧机械扇盘（彻底防止节点互相碰撞或裁切出屏）。
 */

export interface PetPosition {
  x: number;
  y: number;
}

export interface RadialNodePosition {
  index: number;
  angleRad: number;
  angleDeg: number;
  radius: number;
  offsetX: number;
  offsetY: number;
  absX: number;
  absY: number;
  ring: 'inner' | 'outer' | 'orbit';
  labelPlacement: 'top' | 'bottom' | 'left' | 'right';
}

export interface RadialFanLayout {
  mode: 'full-circle' | 'single-arc' | 'dual-arc';
  startAngleDeg: number;
  endAngleDeg: number;
  innerRadius: number;
  outerRadius: number;
  nodes: RadialNodePosition[];
}

export interface ChatAnchorRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const PET_SIZE_DEFAULT = 68;
const VIEWPORT_PADDING = 16;

function clamp(val: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(val, min), max);
}

/**
 * 将桌宠坐标安全钳制在当前可视窗口范围内部，防止越界引发横向滚动条或丢失控件。
 */
export function clampPetPosition(
  x: number,
  y: number,
  viewportW: number,
  viewportH: number,
  petSize = PET_SIZE_DEFAULT,
  margin = VIEWPORT_PADDING,
): PetPosition {
  const maxX = Math.max(margin, viewportW - petSize - margin);
  const maxY = Math.max(margin, viewportH - petSize - margin);
  return {
    x: Math.round(clamp(x, margin, maxX)),
    y: Math.round(clamp(y, margin, maxY)),
  };
}

/**
 * 计算桌宠首次加载或归位时的默认右下角停靠坐标。
 */
export function getDefaultPetPosition(
  viewportW: number,
  viewportH: number,
  petSize = PET_SIZE_DEFAULT,
): PetPosition {
  const rightOffset = viewportW <= 540 ? 16 : 28;
  // 在 1080p @ 150% 缩放等矮视口投影环境下自动抬高默认停靠位，避免遮挡右下角操作按钮与分页器
  const bottomOffset = viewportW <= 540 ? 20 : viewportH <= 780 ? 84 : 28;
  return clampPetPosition(
    viewportW - petSize - rightOffset,
    viewportH - petSize - bottomOffset,
    viewportW,
    viewportH,
    petSize,
    VIEWPORT_PADDING,
  );
}

/**
 * 在 360 个圆周采样角度中寻找不越出安全视口边界的最大连续安全弧区。
 */
function findLongestSafeArc(
  cx: number,
  cy: number,
  radius: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
): { startDeg: number; spanDeg: number } | null {
  const valid: boolean[] = new Array(360).fill(false);
  for (let deg = 0; deg < 360; deg += 1) {
    const rad = (deg * Math.PI) / 180;
    const px = cx + radius * Math.cos(rad);
    const py = cy + radius * Math.sin(rad);
    if (px >= minX && px <= maxX && py >= minY && py <= maxY) {
      valid[deg] = true;
    }
  }

  // 合并跨 0°/360° 边界的连续合法扇区
  const doubled = valid.concat(valid);
  let bestLen = 0;
  let bestStart = 0;
  let curLen = 0;
  let curStart = 0;

  for (let i = 0; i < doubled.length; i += 1) {
    if (doubled[i]) {
      if (curLen === 0) curStart = i;
      curLen += 1;
      if (curLen > bestLen && curStart < 360) {
        bestLen = Math.min(curLen, 360);
        bestStart = curStart;
      }
    } else {
      curLen = 0;
    }
  }

  if (bestLen === 0) return null;
  return { startDeg: bestStart, spanDeg: bestLen };
}

/** 根据节点相对中心的极角、双弧层级与视口边距决定外侧胶囊标签排布方向，避免标签越界或互相遮挡 */
function resolveLabelPlacement(
  angleRad: number,
  absX: number,
  absY: number,
  offsetX: number,
  offsetY: number,
  viewportW: number,
  viewportH: number,
  isDualArcInner: boolean,
): 'top' | 'bottom' | 'left' | 'right' {
  const topGuard = viewportW <= 540 ? 78 : 88;
  const sideGuard = viewportW <= 540 ? 114 : 128;

  if (isDualArcInner) {
    // 双弧内弧紧邻外弧与中心桌宠，仅朝象限边缘盲区或纵轴空区错层摆放，避开外弧节点
    const isWingNode = Math.abs(offsetX) > Math.abs(offsetY) * 1.45;
    let innerPreferred: 'top' | 'bottom' = isWingNode
      ? (offsetY <= 0 ? 'bottom' : 'top')
      : (offsetY <= 0 ? 'top' : 'bottom');
    if (innerPreferred === 'top' && absY < topGuard) innerPreferred = 'bottom';
    if (innerPreferred === 'bottom' && absY > viewportH - topGuard) innerPreferred = 'top';
    return innerPreferred;
  }

  const deg = ((angleRad * 180) / Math.PI + 360) % 360;
  let preferred: 'top' | 'bottom' | 'left' | 'right';
  if (deg >= 45 && deg < 135) preferred = 'bottom';
  else if (deg >= 135 && deg < 225) preferred = 'left';
  else if (deg >= 225 && deg < 315) preferred = 'top';
  else preferred = 'right';

  // 若首选外侧贴近视口边缘，自动回退到屏幕内安全方向
  const cornerEdgeGuard = viewportW <= 540 ? 42 : 48;
  if (preferred === 'left' && absX < sideGuard) return absY > viewportH - 110 ? 'top' : 'bottom';
  if (preferred === 'right' && absX > viewportW - sideGuard) return absY > viewportH - 110 ? 'top' : 'bottom';
  if ((preferred === 'top' || preferred === 'bottom') && absX > viewportW - cornerEdgeGuard) return 'left';
  if ((preferred === 'top' || preferred === 'bottom') && absX < cornerEdgeGuard) return 'right';
  if (preferred === 'top' && absY < topGuard) return 'bottom';
  if (preferred === 'bottom' && absY > viewportH - topGuard) return 'top';
  return preferred;
}

/**
 * 计算围绕桌宠中心点展开的环形/扇形快捷菜单布局。
 * @param cx 桌宠中心点 X 坐标
 * @param cy 桌宠中心点 Y 坐标
 * @param viewportW 当前视口宽度
 * @param viewportH 当前视口高度
 * @param count 扇形展开菜单条目数
 */
export function computeRadialFanLayout(
  cx: number,
  cy: number,
  viewportW: number,
  viewportH: number,
  count: number,
): RadialFanLayout {
  if (count <= 0) {
    return {
      mode: 'full-circle',
      startAngleDeg: 0,
      endAngleDeg: 360,
      innerRadius: 112,
      outerRadius: 112,
      nodes: [],
    };
  }

  const compact = viewportW <= 540;
  const safeEdgeX = compact ? 38 : 50;
  const safeEdgeTop = compact ? 46 : 52;
  const safeEdgeBottom = compact ? 42 : 50;

  const minX = safeEdgeX;
  const maxX = Math.max(minX + 20, viewportW - safeEdgeX);
  const minY = safeEdgeTop;
  const maxY = Math.max(minY + 20, viewportH - safeEdgeBottom);

  const fullOrbitRadius = compact
    ? Math.min(106, Math.max(82, (viewportW - 124) / 2))
    : count <= 4
      ? 122
      : 128;

  // 条件 1：桌宠位于相对开阔区域，四方均容得下 360° 全向卫星环绕展开
  const canFullCircle =
    cx - fullOrbitRadius >= minX &&
    cx + fullOrbitRadius <= maxX &&
    cy - fullOrbitRadius >= minY &&
    cy + fullOrbitRadius <= maxY;

  if (canFullCircle) {
    const startDeg = -90;
    const stepDeg = 360 / count;
    const nodes: RadialNodePosition[] = Array.from({ length: count }, (_, index) => {
      const angleDeg = startDeg + index * stepDeg;
      const angleRad = (angleDeg * Math.PI) / 180;
      const offsetX = Math.round(fullOrbitRadius * Math.cos(angleRad));
      const offsetY = Math.round(fullOrbitRadius * Math.sin(angleRad));
      const absX = cx + offsetX;
      const absY = cy + offsetY;
      return {
        index,
        angleRad,
        angleDeg,
        radius: fullOrbitRadius,
        offsetX,
        offsetY,
        absX,
        absY,
        ring: 'orbit',
        labelPlacement: resolveLabelPlacement(
          angleRad,
          absX,
          absY,
          offsetX,
          offsetY,
          viewportW,
          viewportH,
          false,
        ),
      };
    });
    return {
      mode: 'full-circle',
      startAngleDeg: startDeg,
      endAngleDeg: startDeg + 360,
      innerRadius: fullOrbitRadius,
      outerRadius: fullOrbitRadius,
      nodes,
    };
  }

  // 条件 2：靠近屏幕边缘或角落，扫描最宽阔的连续可用扇形角度；4 项以内的精简阵列优先舒展单弧
  const baseFanRadius = count <= 4 ? (compact ? 114 : 148) : compact ? 104 : 130;
  let safeArc = findLongestSafeArc(cx, cy, baseFanRadius, minX, maxX, minY, maxY);
  let activeRadius = baseFanRadius;

  if (!safeArc || safeArc.spanDeg < 75) {
    const fallbackRadius = compact ? 86 : 108;
    const shrunkArc = findLongestSafeArc(cx, cy, fallbackRadius, minX, maxX, minY, maxY);
    if (shrunkArc && (!safeArc || shrunkArc.spanDeg > safeArc.spanDeg)) {
      safeArc = shrunkArc;
      activeRadius = fallbackRadius;
    }
  }

  // 兜底向屏幕中心方向展开 130° 扇形；角落双弧尽量保留完整 90°+ 象限扇面
  const centerAngleDeg = (Math.atan2(viewportH / 2 - cy, viewportW / 2 - cx) * 180) / Math.PI;
  const edgePad = safeArc && safeArc.spanDeg >= 158 ? 8 : 4;
  const resolvedStartDeg = safeArc
    ? safeArc.startDeg + Math.min(edgePad, safeArc.spanDeg * 0.05)
    : centerAngleDeg - 65;
  const resolvedSpanDeg = safeArc
    ? Math.max(82, Math.min(safeArc.spanDeg - edgePad * 2, 210))
    : 130;

  // 若扇区足够宽广，单弧均布展开；若偏窄（常见于四角），启用宽间距双弧机械扇面避免邻近按钮或标签碰撞
  const isWideFan = resolvedSpanDeg >= 158;
  const isDualArc = !isWideFan && count >= 5;
  const innerR = compact ? 96 : 122;
  const outerR = compact ? 178 : 224;
  const outerCount = Math.ceil(count / 2);
  const innerCount = Math.floor(count / 2);
  const innerInset = Math.min(11, resolvedSpanDeg * 0.13);

  const endDeg = resolvedStartDeg + resolvedSpanDeg;
  const nodes: RadialNodePosition[] = Array.from({ length: count }, (_, index) => {
    let angleDeg: number;
    let r = activeRadius;
    let ring: 'inner' | 'outer' | 'orbit' = 'orbit';

    if (isDualArc) {
      const isOuter = index % 2 === 0;
      if (isOuter) {
        const outerIdx = Math.floor(index / 2);
        const t = outerCount <= 1 ? 0.5 : outerIdx / (outerCount - 1);
        angleDeg = resolvedStartDeg + t * resolvedSpanDeg;
        r = outerR;
        ring = 'outer';
      } else {
        const innerIdx = Math.floor((index - 1) / 2);
        const t = innerCount <= 1 ? 0.5 : innerIdx / (innerCount - 1);
        angleDeg = resolvedStartDeg + innerInset + t * Math.max(12, resolvedSpanDeg - innerInset * 2);
        r = innerR;
        ring = 'inner';
      }
    } else {
      const t = count === 1 ? 0.5 : index / (count - 1);
      angleDeg = resolvedStartDeg + t * resolvedSpanDeg;
    }

    const angleRad = (angleDeg * Math.PI) / 180;
    const rawAbsX = cx + r * Math.cos(angleRad);
    const rawAbsY = cy + r * Math.sin(angleRad);
    const clampedAbsX = clamp(rawAbsX, minX, maxX);
    const clampedAbsY = clamp(rawAbsY, minY, maxY);

    const absX = Math.round(clampedAbsX);
    const absY = Math.round(clampedAbsY);
    const offsetX = Math.round(clampedAbsX - cx);
    const offsetY = Math.round(clampedAbsY - cy);

    return {
      index,
      angleRad,
      angleDeg,
      radius: Math.round(Math.hypot(offsetX, offsetY)),
      offsetX,
      offsetY,
      absX,
      absY,
      ring,
      labelPlacement: resolveLabelPlacement(
        angleRad,
        absX,
        absY,
        offsetX,
        offsetY,
        viewportW,
        viewportH,
        ring === 'inner',
      ),
    };
  });

  return {
    mode: isDualArc ? 'dual-arc' : 'single-arc',
    startAngleDeg: resolvedStartDeg,
    endAngleDeg: endDeg,
    innerRadius: isDualArc ? innerR : activeRadius,
    outerRadius: isDualArc ? outerR : activeRadius,
    nodes,
  };
}

/**
 * 根据桌宠当前坐标，计算弹出「AI 代码知识问答对话舱」的最佳屏幕矩形坐标。
 * 确保弹窗就近跟随桌宠并完整停留在当前视口边界之内。
 */
export function computeChatAnchorRect(
  petPos: PetPosition,
  viewportW: number,
  viewportH: number,
  expanded: boolean,
  petSize = PET_SIZE_DEFAULT,
): ChatAnchorRect {
  const margin = viewportW <= 540 ? 12 : 20;
  const maxWidth = Math.max(260, viewportW - margin * 2);
  const maxHeight = Math.max(320, viewportH - margin * 2 - 24);

  const targetWidth = expanded ? Math.min(600, maxWidth) : Math.min(420, maxWidth);
  const targetHeight = expanded ? Math.min(690, maxHeight) : Math.min(584, maxHeight);

  if (viewportW <= 540) {
    return {
      left: Math.round((viewportW - targetWidth) / 2),
      top: Math.max(margin, Math.round(viewportH - targetHeight - margin)),
      width: Math.round(targetWidth),
      height: Math.round(targetHeight),
    };
  }

  const petRight = petPos.x + petSize;
  const petBottom = petPos.y + petSize;

  // 若桌宠在右半屏，使面板右边缘贴近桌宠右边缘向左延伸；若在左半屏，从桌宠左边缘向右延伸
  const preferLeftAlign = petPos.x + petSize / 2 < viewportW / 2;
  const idealLeft = preferLeftAlign ? petPos.x : petRight - targetWidth;

  // 若桌宠在下半屏，优先朝桌宠上方展开或底边对齐；在上半屏，顶边对齐向下展开
  const preferTopAlign = petPos.y + petSize / 2 < viewportH / 2;
  const idealTop = preferTopAlign ? petPos.y : petBottom - targetHeight;

  return {
    left: Math.round(clamp(idealLeft, margin, viewportW - targetWidth - margin)),
    top: Math.round(clamp(idealTop, margin + 52, viewportH - targetHeight - margin)),
    width: Math.round(targetWidth),
    height: Math.round(targetHeight),
  };
}
