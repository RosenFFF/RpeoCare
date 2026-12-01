'use client';

import { useEffect, useId, useRef } from 'react';

export type MascotMood = 'idle' | 'hover' | 'dragging' | 'fan' | 'busy';

export interface TrailParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  alpha: number;
  decay: number;
  kind: 'diamond' | 'ring' | 'dot';
}

/**
 * 拖拽桌宠飞行时的高清 2D Canvas 星尘尾迹层。
 * 仅在活跃拖拽或仍有未消散粒子时运行 requestAnimationFrame，零空闲开销，并尊重减少动态效果设置。
 */
export function MascotTrailCanvas({
  active,
  petCenterX,
  petCenterY,
}: {
  active: boolean;
  petCenterX: number;
  petCenterY: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const particlesRef = useRef<TrailParticle[]>([]);
  const rafRef = useRef<number | null>(null);
  const lastSpawnRef = useRef<{ x: number; y: number }>({ x: petCenterX, y: petCenterY });
  const activeRef = useRef(active);
  activeRef.current = active;

  // 位置移动且处于拖拽状态时生成轻量级几何粒子
  useEffect(() => {
    if (!active) {
      lastSpawnRef.current = { x: petCenterX, y: petCenterY };
      return;
    }
    if (typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return;
    }

    const dx = petCenterX - lastSpawnRef.current.x;
    const dy = petCenterY - lastSpawnRef.current.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 4) return;

    lastSpawnRef.current = { x: petCenterX, y: petCenterY };
    const count = Math.min(3, Math.max(1, Math.floor(dist / 10)));
    const kinds: TrailParticle['kind'][] = ['diamond', 'ring', 'dot'];

    for (let i = 0; i < count; i += 1) {
      particlesRef.current.push({
        x: petCenterX + (Math.random() - 0.5) * 18,
        y: petCenterY + 14 + (Math.random() - 0.5) * 14,
        vx: -dx * 0.04 + (Math.random() - 0.5) * 0.9,
        vy: -dy * 0.04 + Math.random() * 0.7 + 0.3,
        size: 2.2 + Math.random() * 3.4,
        alpha: 0.78,
        decay: 0.028 + Math.random() * 0.018,
        kind: kinds[(Math.random() * kinds.length) | 0],
      });
    }

    // 限制粒子总数，保持满帧率
    if (particlesRef.current.length > 72) {
      particlesRef.current.splice(0, particlesRef.current.length - 72);
    }
  }, [active, petCenterX, petCenterY]);

  useEffect(() => {
    if (!active && particlesRef.current.length === 0) return;

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const syncCanvasSize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      }
    };
    syncCanvasSize();

    const step = () => {
      syncCanvasSize();
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);

      const isDark = document.documentElement.dataset.theme === 'dark';
      const primaryRgb = isDark ? '143, 192, 189' : '47, 112, 116';
      const secondaryRgb = isDark ? '183, 217, 214' : '32, 91, 95';

      const list = particlesRef.current;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const p = list[i];
        p.x += p.vx;
        p.y += p.vy;
        p.alpha -= p.decay;
        if (p.alpha <= 0.02) {
          list.splice(i, 1);
          continue;
        }

        ctx.save();
        ctx.translate(p.x, p.y);
        if (p.kind === 'diamond') {
          ctx.rotate(Math.PI / 4 + p.alpha);
          ctx.fillStyle = `rgba(${primaryRgb}, ${p.alpha.toFixed(3)})`;
          ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size);
        } else if (p.kind === 'ring') {
          ctx.strokeStyle = `rgba(${secondaryRgb}, ${(p.alpha * 0.85).toFixed(3)})`;
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          ctx.arc(0, 0, p.size * 0.9, 0, Math.PI * 2);
          ctx.stroke();
        } else {
          ctx.fillStyle = `rgba(${primaryRgb}, ${p.alpha.toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(0, 0, p.size * 0.55, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }

      if (activeRef.current || list.length > 0) {
        rafRef.current = window.requestAnimationFrame(step);
      } else {
        rafRef.current = null;
        ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
      }
    };

    if (rafRef.current === null) {
      rafRef.current = window.requestAnimationFrame(step);
    }

    return () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [active]);

  return <canvas ref={canvasRef} className="cs-mascot-trail-canvas" aria-hidden="true" />;
}

/**
 * RepoCare 品牌桌宠核心视觉形象——「CareCore · 瓷核小智」。
 * 传承 BrandMark 的 C 形量子星环与 Git 分支节点基因，结合全局 60fps 指针眼神追踪、
 * 物理拖拽倾斜、离子悬停推进器及 5 态交互神态渲染。
 */
export function CareCoreMascot({
  mood,
  tiltDeg = 0,
  compact = false,
  petCenter,
  pointerRad,
}: {
  mood: MascotMood;
  tiltDeg?: number;
  compact?: boolean;
  petCenter?: { x: number; y: number };
  /** 当扇形菜单悬停某选项时传入雷达引导角 */
  pointerRad?: number | null;
}) {
  const visorGazeRef = useRef<SVGGElement | null>(null);
  const centerRef = useRef(petCenter);
  centerRef.current = petCenter;
  const uid = useId().replace(/:/g, '');
  const bodyGradId = `carecoreBodyGrad-${uid}`;
  const visorGradId = `carecoreVisorGrad-${uid}`;
  const rimGradId = `carecoreRimGrad-${uid}`;
  const thrusterGradId = `carecoreThrusterGrad-${uid}`;

  // 仅在指针移动且视线尚未收敛时按需运行 requestAnimationFrame，静止或隐藏标签页时零空转开销
  useEffect(() => {
    if (compact || typeof window === 'undefined') return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    let targetX = 0;
    let targetY = 0;
    let curX = 0;
    let curY = 0;
    let rafId = 0;
    let running = false;

    const updateGaze = () => {
      curX += (targetX - curX) * 0.22;
      curY += (targetY - curY) * 0.22;
      if (visorGazeRef.current) {
        visorGazeRef.current.style.transform = `translate(${curX.toFixed(2)}px, ${curY.toFixed(2)}px)`;
      }
      if (Math.abs(targetX - curX) > 0.03 || Math.abs(targetY - curY) > 0.03) {
        rafId = window.requestAnimationFrame(updateGaze);
      } else {
        running = false;
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const center = centerRef.current;
      if (!center) return;
      const dx = e.clientX - center.x;
      const dy = e.clientY - center.y;
      const dist = Math.hypot(dx, dy) || 1;
      const factor = Math.min(1, dist / 240);
      targetX = (dx / dist) * 3.8 * factor;
      targetY = (dy / dist) * 2.6 * factor;
      if (!running && !document.hidden) {
        running = true;
        rafId = window.requestAnimationFrame(updateGaze);
      }
    };

    window.addEventListener('pointermove', onPointerMove, { passive: true });

    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [compact]);

  const size = compact ? 32 : 68;
  const radarDeg = typeof pointerRad === 'number' ? (pointerRad * 180) / Math.PI : null;

  return (
    <div
      className={`cs-mascot-stage is-${mood} ${compact ? 'is-compact' : ''}`}
      style={!compact ? { transform: `rotate(${tiltDeg.toFixed(1)}deg)` } : undefined}
      aria-hidden="true"
    >
      {/* 底部悬空呼吸投射阴影 */}
      {!compact && <span className="cs-mascot-shadow" />}

      <svg
        width={size}
        height={size}
        viewBox="0 0 80 80"
        fill="none"
        className="cs-mascot-svg"
      >
        <defs>
          <radialGradient id={bodyGradId} cx="35%" cy="28%" r="72%">
            <stop offset="0%" stopColor="var(--surface)" />
            <stop offset="58%" stopColor="var(--surface-subtle)" />
            <stop offset="100%" stopColor="var(--art-front)" />
          </radialGradient>
          <linearGradient id={visorGradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#122123" />
            <stop offset="55%" stopColor="#193033" />
            <stop offset="100%" stopColor="#0b1517" />
          </linearGradient>
          <linearGradient id={rimGradId} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="var(--accent-mid)" />
            <stop offset="50%" stopColor="var(--accent)" />
            <stop offset="100%" stopColor="var(--action)" />
          </linearGradient>
          <radialGradient id={thrusterGradId} cx="50%" cy="0%" r="85%">
            <stop offset="0%" stopColor="var(--accent-mid)" stopOpacity="0.9" />
            <stop offset="65%" stopColor="var(--accent)" stopOpacity="0.45" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* 外层：品牌 C 形量子陀螺仪星环与刻度轨 */}
        {!compact && (
          <g className="cs-mascot-orbit-outer">
            <circle
              cx="40"
              cy="40"
              r="36"
              stroke="var(--accent-border)"
              strokeWidth="1.2"
              strokeDasharray="3 5"
              opacity="0.72"
            />
            <path
              d="M65.4 14.6 A 36 36 0 1 0 65.4 65.4"
              stroke={`url(#${rimGradId})`}
              strokeWidth="2.1"
              strokeLinecap="round"
              opacity="0.9"
            />
            <circle cx="65.4" cy="14.6" r="2.7" fill="var(--accent)" />
            <circle cx="65.4" cy="65.4" r="2.2" fill="var(--accent-mid)" />
          </g>
        )}

        {/* 内层反向旋转能量环 */}
        {!compact && (
          <g className="cs-mascot-orbit-inner">
            <path
              d="M17 26 A 27 27 0 0 1 63 26"
              stroke="var(--accent)"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeDasharray="10 6"
              opacity="0.55"
            />
            <path
              d="M63 54 A 27 27 0 0 1 17 54"
              stroke="var(--accent-mid)"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeDasharray="8 7"
              opacity="0.55"
            />
          </g>
        )}

        {/* 扇形展开且鼠标悬停条目时亮起的雷达瞄准扇束 */}
        {radarDeg !== null && !compact && (
          <g transform={`rotate(${radarDeg.toFixed(1)} 40 40)`}>
            <line
              x1="56"
              y1="40"
              x2="77"
              y2="40"
              stroke="var(--accent)"
              strokeWidth="2.2"
              strokeLinecap="round"
            />
            <circle cx="77" cy="40" r="2.8" fill="var(--accent)" />
          </g>
        )}

        {/* 拖拽悬浮飞行时底部点亮的离子喷口尾焰 */}
        {!compact && (
          <g className="cs-mascot-thruster">
            <ellipse cx="32" cy="65" rx="4.5" ry="7" fill={`url(#${thrusterGradId})`} />
            <ellipse cx="48" cy="65" rx="4.5" ry="7" fill={`url(#${thrusterGradId})`} />
            <ellipse cx="40" cy="66" rx="7" ry="10" fill={`url(#${thrusterGradId})`} />
          </g>
        )}

        {/* 主体浮动躯干 */}
        <g className="cs-mascot-body-group">
          {/* 顶部 Git 分支双传感器天线 */}
          <path
            d="M31 20 L27 11 M49 20 L53 11"
            stroke="var(--action)"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <circle cx="27" cy="10.5" r="2.7" fill="var(--accent)" className="cs-mascot-beacon" />
          <circle cx="53" cy="10.5" r="2.3" fill="var(--action)" />

          {/* 左右精密耳罩翼（带青瓷点缀） */}
          <rect x="13" y="34" width="6" height="16" rx="3" fill="var(--action)" />
          <rect x="14.5" y="38" width="2.2" height="8" rx="1" fill="var(--accent-mid)" />
          <rect x="61" y="34" width="6" height="16" rx="3" fill="var(--action)" />
          <rect x="63.3" y="38" width="2.2" height="8" rx="1" fill="var(--accent-mid)" />

          {/* 胶囊陶瓷外壳 */}
          <rect
            x="17"
            y="19"
            width="46"
            height="43"
            rx="19"
            fill={`url(#${bodyGradId})`}
            stroke="var(--action)"
            strokeWidth="2.4"
          />

          {/* 胸口微小品牌代码徽记（C-R 核心符号） */}
          <path
            d="M35 56 H45"
            stroke="var(--accent)"
            strokeWidth="2.2"
            strokeLinecap="round"
            opacity="0.85"
          />

          {/* 深邃黑晶光学面罩 (OLED Visor) */}
          <rect
            x="22.5"
            y="25.5"
            width="35"
            height="25"
            rx="12"
            fill={`url(#${visorGradId})`}
            stroke="var(--accent-border)"
            strokeWidth="1.2"
          />

          {/* 玻璃反光切线 */}
          <path
            d="M27.5 30.2 C31 27.6 38 27.5 42 28.4"
            stroke="#ffffff"
            strokeWidth="1.4"
            strokeLinecap="round"
            opacity="0.28"
          />

          {/* 眼睛 / 表情层：随指针 60fps 视线偏移 */}
          <g ref={visorGazeRef} className="cs-mascot-gaze">
            {mood === 'busy' ? (
              /* AI 流式思考中：四频谱声波律动柱 */
              <g className="cs-mascot-eq">
                <rect x="30" y="33" width="3" height="10" rx="1.5" fill="#5eead4" />
                <rect x="35.5" y="30" width="3" height="16" rx="1.5" fill="#99f6e4" />
                <rect x="41" y="32" width="3" height="12" rx="1.5" fill="#5eead4" />
                <rect x="46.5" y="34" width="3" height="8" rx="1.5" fill="#2dd4bf" />
              </g>
            ) : mood === 'hover' ? (
              /* 鼠标悬停：开心弯月笑眼 */
              <g>
                <path
                  d="M28.5 39 Q32 33.5 35.5 39"
                  stroke="#5eead4"
                  strokeWidth="2.6"
                  strokeLinecap="round"
                  fill="none"
                />
                <path
                  d="M44.5 39 Q48 33.5 51.5 39"
                  stroke="#5eead4"
                  strokeWidth="2.6"
                  strokeLinecap="round"
                  fill="none"
                />
                <path
                  d="M37.5 43.2 Q40 45.8 42.5 43.2"
                  stroke="#99f6e4"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  fill="none"
                />
              </g>
            ) : mood === 'fan' ? (
              /* 扇形菜单打开：星核校准矩阵大眼 */
              <g>
                <circle cx="32" cy="38" r="4.1" stroke="#5eead4" strokeWidth="2" />
                <circle cx="32" cy="38" r="1.6" fill="#ccfbf1" />
                <circle cx="48" cy="38" r="4.1" stroke="#5eead4" strokeWidth="2" />
                <circle cx="48" cy="38" r="1.6" fill="#ccfbf1" />
                <path d="M38 43 H42" stroke="#5eead4" strokeWidth="1.8" strokeLinecap="round" />
              </g>
            ) : (
              /* 日常 idle 与拖拽中：灵动带自动眨眼的发光胶囊瞳孔 */
              <g className="cs-mascot-eyes-blink">
                <rect
                  x="29.5"
                  y={mood === 'dragging' ? '34' : '33.5'}
                  width="5"
                  height={mood === 'dragging' ? '8' : '9.2'}
                  rx="2.5"
                  fill="#5eead4"
                />
                <circle cx="31.2" cy="36" r="1.1" fill="#ffffff" opacity="0.9" />
                <rect
                  x="45.5"
                  y={mood === 'dragging' ? '34' : '33.5'}
                  width="5"
                  height={mood === 'dragging' ? '8' : '9.2'}
                  rx="2.5"
                  fill="#5eead4"
                />
                <circle cx="47.2" cy="36" r="1.1" fill="#ffffff" opacity="0.9" />
                {mood === 'dragging' ? (
                  <circle cx="40" cy="44" r="1.8" stroke="#99f6e4" strokeWidth="1.5" />
                ) : (
                  <path
                    d="M38 43.6 Q40 45 42 43.6"
                    stroke="#2dd4bf"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    opacity="0.85"
                  />
                )}
              </g>
            )}
          </g>
        </g>
      </svg>
    </div>
  );
}
