'use client';

import { useEffect, useRef } from 'react';

/** 极简频谱条数量（控制在 16~20 根区间，保持 Swiss Editorial 精密秩序） */
const BAR_COUNT = 18;
/** 无外部尺寸约束时的默认逻辑画布宽度（px） */
const DEFAULT_WIDTH = 124;
/** 无外部尺寸约束时的默认逻辑画布高度（px） */
const DEFAULT_HEIGHT = 28;
/** Web Audio AnalyserNode FFT 采样窗口大小 */
const ANALYSER_FFT_SIZE = 64;

/** 静默与低动效模式下的对称基准标尺轮廓权重 [0, 1] */
const CALIBRATED_PROFILE: readonly number[] = [
  0.16, 0.22, 0.30, 0.24, 0.40, 0.56, 0.44, 0.72, 0.92,
  0.86, 0.68, 0.48, 0.58, 0.36, 0.26, 0.32, 0.20, 0.16,
];

export interface VoiceWaveformProps {
  /** 是否处于实时语音采集激活态 */
  active: boolean;
  /** 可选自定义样式类名 */
  className?: string;
}

interface WaveformPalette {
  /** 主频谱高亮色，源自 CSS 令牌 --accent */
  accent: string;
  /** 柔和底槽/辅刻度色，源自 CSS 令牌 --accent-soft */
  accentSoft: string;
  /** 中心基准线与静默刻度色，源自 CSS 令牌 --line */
  line: string;
  /** 是否成功解析到全站 CSS 主题令牌（无样式表测试环境下回退至 currentColor） */
  hasTokens: boolean;
}

/**
 * 从挂载的 canvas 计算样式实时读取全站设计令牌，确保亮/暗主题无缝适配。
 */
function readWaveformPalette(canvas: HTMLCanvasElement): WaveformPalette {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return {
      accent: 'currentColor',
      accentSoft: 'currentColor',
      line: 'currentColor',
      hasTokens: false,
    };
  }

  const styles = window.getComputedStyle(canvas);
  const accent = styles.getPropertyValue('--accent').trim();
  const accentSoft = styles.getPropertyValue('--accent-soft').trim();
  const line = styles.getPropertyValue('--line').trim();

  return {
    accent: accent || 'currentColor',
    accentSoft: accentSoft || accent || 'currentColor',
    line: line || accentSoft || 'currentColor',
    hasTokens: Boolean(accent && accentSoft && line),
  };
}

/**
 * 检测系统“减少动态效果”无障碍偏好，SSR/Node 环境下安全返回 false。
 */
function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/**
 * 获取跨浏览器兼容的 AudioContext 构造函数。
 */
function getAudioContextCtor(): (typeof AudioContext) | null {
  if (typeof window === 'undefined') return null;
  const win = window as Window & {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  if (win.AudioContext) return win.AudioContext;
  if (typeof AudioContext !== 'undefined') return AudioContext;
  return win.webkitAudioContext ?? null;
}

/**
 * 同步高清 DPR 画布缓冲分辨率，返回当前逻辑绘制尺寸。
 */
function syncCanvasResolution(canvas: HTMLCanvasElement): { width: number; height: number; dpr: number } {
  const rect = typeof canvas.getBoundingClientRect === 'function'
    ? canvas.getBoundingClientRect()
    : { width: 0, height: 0 };
  const width = rect.width > 0 ? rect.width : DEFAULT_WIDTH;
  const height = rect.height > 0 ? rect.height : DEFAULT_HEIGHT;
  const rawDpr = typeof window !== 'undefined' && typeof window.devicePixelRatio === 'number'
    ? window.devicePixelRatio
    : 1;
  const dpr = Math.min(Math.max(rawDpr, 1), 3);

  const pixelWidth = Math.max(1, Math.round(width * dpr));
  const pixelHeight = Math.max(1, Math.round(height * dpr));

  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }

  return { width, height, dpr };
}

/**
 * 绘制圆角矩形竖向频谱条，兼容不支持 CanvasRenderingContext2D.roundRect 的运行环境。
 */
function fillRoundedBar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) {
  const r = Math.min(radius, width / 2, height / 2);
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath();
    ctx.roundRect(x, y, width, height, r);
    ctx.fill();
    return;
  }
  if (typeof ctx.beginPath === 'function' && typeof ctx.arcTo === 'function') {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + width, y, x + width, y + height, r);
    ctx.arcTo(x + width, y + height, x, y + height, r);
    ctx.arcTo(x, y + height, x, y, r);
    ctx.arcTo(x, y, x + width, y, r);
    ctx.closePath();
    ctx.fill();
    return;
  }
  ctx.fillRect(x, y, width, height);
}

/**
 * 在画布上渲染一帧 Swiss Editorial 风格青瓷微频谱标尺。
 */
function renderWaveformFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  palette: WaveformPalette,
  levels: ArrayLike<number>,
  mode: 'idle' | 'reduced-active' | 'live',
) {
  ctx.clearRect(0, 0, width, height);

  const horizontalPad = Math.max(4, Math.min(8, width * 0.04));
  const usableWidth = Math.max(BAR_COUNT * 2, width - horizontalPad * 2);
  const step = usableWidth / BAR_COUNT;
  const barWidth = Math.max(2, Math.min(3.2, step * 0.44));
  const centerY = height / 2;
  const maxBarHeight = Math.max(6, height - 6);
  const minBarHeight = mode === 'idle' ? 3 : 4;

  // 1. 绘制 1px 精密水平中轴基准线（--line）
  ctx.save();
  ctx.fillStyle = palette.line;
  ctx.globalAlpha = palette.hasTokens ? (mode === 'idle' ? 0.65 : 0.85) : 0.24;
  ctx.fillRect(horizontalPad, Math.round(centerY) - 0.5, usableWidth, 1);
  ctx.restore();

  // 2. 逐条绘制对称分布的圆角竖向微频谱条
  for (let i = 0; i < BAR_COUNT; i += 1) {
    const rawLevel = levels[i] ?? 0;
    const clampedLevel = Math.max(0, Math.min(1, rawLevel));
    const x = horizontalPad + i * step + (step - barWidth) / 2;

    if (mode === 'idle') {
      // 静默待命态：极克制的微标尺刻度，无动态扰动
      const idleHeight = minBarHeight + clampedLevel * 4;
      const y = centerY - idleHeight / 2;
      ctx.save();
      ctx.fillStyle = palette.line;
      ctx.globalAlpha = palette.hasTokens ? 0.9 : 0.3;
      fillRoundedBar(ctx, x, y, barWidth, idleHeight, barWidth / 2);
      ctx.restore();
      continue;
    }

    // 激活态底槽刻度（--accent-soft），增强编辑部仪表标尺质感
    const trackHeight = minBarHeight + (CALIBRATED_PROFILE[i] ?? 0.3) * (maxBarHeight * 0.34);
    ctx.save();
    ctx.fillStyle = palette.accentSoft;
    ctx.globalAlpha = palette.hasTokens ? 0.72 : 0.16;
    fillRoundedBar(ctx, x, centerY - trackHeight / 2, barWidth, trackHeight, barWidth / 2);
    ctx.restore();

    // 主信号频谱条（--accent），依音量或减动效标尺对称起伏
    const barHeight = Math.max(minBarHeight, minBarHeight + clampedLevel * (maxBarHeight - minBarHeight));
    const y = centerY - barHeight / 2;

    ctx.save();
    if (mode === 'reduced-active') {
      const isCoreBand = i >= 4 && i <= 13;
      ctx.fillStyle = isCoreBand ? palette.accent : palette.accentSoft;
      ctx.globalAlpha = palette.hasTokens ? (isCoreBand ? 0.88 : 0.95) : (isCoreBand ? 0.75 : 0.3);
    } else {
      ctx.fillStyle = clampedLevel > 0.16 ? palette.accent : palette.accentSoft;
      ctx.globalAlpha = palette.hasTokens
        ? Math.min(1, 0.56 + clampedLevel * 0.44)
        : Math.min(0.95, 0.32 + clampedLevel * 0.63);
    }
    fillRoundedBar(ctx, x, y, barWidth, barHeight, barWidth / 2);
    ctx.restore();
  }
}

/**
 * 基于时间相位生成确定性柔和呼吸频谱包络（在拒权麦克风或无 AudioContext 环境时零异常回退）。
 */
function sampleSimulatedBreathing(elapsedSec: number, out: Float64Array) {
  for (let i = 0; i < BAR_COUNT; i += 1) {
    const centerDist = Math.abs(i - (BAR_COUNT - 1) / 2) / ((BAR_COUNT - 1) / 2);
    const envelope = 1 - centerDist * 0.55;
    const waveA = 0.5 + 0.5 * Math.sin(elapsedSec * 2.7 + i * 0.52);
    const waveB = 0.5 + 0.5 * Math.cos(elapsedSec * 1.45 - i * 0.37);
    const target = (0.14 + (waveA * 0.52 + waveB * 0.34) * 0.58) * envelope;
    out[i] = out[i] * 0.76 + target * 0.24;
  }
}

/**
 * 将 AnalyserNode（fftSize=64，共 32 个频段）的实时语音频谱映射到 18 根微频谱条。
 */
function sampleLiveAudioSpectrum(freqData: Uint8Array, elapsedSec: number, out: Float64Array) {
  const binCount = freqData.length;
  // 人声能量主要集中在中低频段（避开 0 号直流偏置，取 1..20 号频段做对称映射）
  const activeBins = Math.min(Math.max(1, binCount - 1), 20);
  const half = BAR_COUNT / 2;

  for (let i = 0; i < BAR_COUNT; i += 1) {
    // 两侧对称向中心聚焦，让视觉重心稳定在示波器中央
    const mirrorRatio = Math.abs(i - (BAR_COUNT - 1) / 2) / half;
    const binIndex = Math.min(binCount - 1, 1 + Math.floor(mirrorRatio * (activeBins - 1)));
    const rawEnergy = (freqData[binIndex] ?? 0) / 255;

    // 当麦克风环境极度安静时保留极其轻微的待机呼吸感，避免界面看似冻结
    const whisperFloor = 0.08 + 0.05 * (0.5 + 0.5 * Math.sin(elapsedSec * 2.1 + i * 0.45));
    const boosted = Math.pow(rawEnergy, 0.85);
    const target = Math.max(whisperFloor, boosted);
    out[i] = out[i] * 0.66 + target * 0.34;
  }
}

/**
 * CodeStudio 实时语音声波频谱示波器（Web Audio API + 高清 DPR Canvas）。
 *
 * 特性与降级保障：
 * - `active` 为 `true` 时采集麦克风音频流并连接 `AudioContext` + `AnalyserNode(fftSize = 64)`。
 * - 严格从计算样式读取全站 `--accent`、`--accent-soft` 与 `--line` 令牌，实时响应亮/暗双主题切换。
 * - 若系统启用 `prefers-reduced-motion: reduce`，则不开启高频动画，仅绘制静默稳定激活标尺。
 * - 若麦克风未授权或环境不支持 Web Audio API，无声回退至确定性模拟呼吸条。
 * - `active` 转为 `false` 或组件卸载时，立即停止所有 `MediaStreamTrack`、关闭 `AudioContext` 并取消 `requestAnimationFrame`。
 */
export function VoiceWaveform({ active, className }: VoiceWaveformProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let cancelled = false;
    let stream: MediaStream | null = null;
    let audioContext: AudioContext | null = null;
    let sourceNode: MediaStreamAudioSourceNode | null = null;
    let analyser: AnalyserNode | null = null;
    let freqBuffer: Uint8Array<ArrayBuffer> | null = null;
    let rafId: number | null = null;

    let palette = readWaveformPalette(canvas);
    let reducedMotion = prefersReducedMotion();
    const smoothedLevels = new Float64Array(BAR_COUNT);
    const idleLevels = CALIBRATED_PROFILE.map(v => v * 0.35);

    const stopAnimationLoop = () => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const stopAudioCapture = () => {
      if (sourceNode) {
        try {
          sourceNode.disconnect();
        } catch {
          // 忽略已断开节点的清理异常
        }
        sourceNode = null;
      }
      if (analyser) {
        try {
          analyser.disconnect();
        } catch {
          // 忽略已断开节点的清理异常
        }
        analyser = null;
      }
      freqBuffer = null;
      if (stream) {
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {
            // 忽略音轨停止异常
          }
        }
        stream = null;
      }
      if (audioContext) {
        const closing = audioContext;
        audioContext = null;
        if (closing.state !== 'closed') {
          void closing.close().catch(() => {
            // 忽略重复关闭 AudioContext 产生的异常
          });
        }
      }
    };

    const stopAudioAndLoop = () => {
      stopAnimationLoop();
      stopAudioCapture();
    };

    const drawStaticSnapshot = () => {
      const { width, height, dpr } = syncCanvasResolution(canvas);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (!active) {
        renderWaveformFrame(ctx, width, height, palette, idleLevels, 'idle');
      } else {
        renderWaveformFrame(ctx, width, height, palette, CALIBRATED_PROFILE, 'reduced-active');
      }
    };

    const startAnimationLoop = () => {
      if (rafId !== null || typeof requestAnimationFrame !== 'function') {
        drawStaticSnapshot();
        return;
      }
      const startTime = typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();

      const tick = (now: number) => {
        if (cancelled || !active || reducedMotion) {
          rafId = null;
          return;
        }
        const elapsedSec = Math.max(0, (now - startTime) / 1000);
        if (analyser && freqBuffer) {
          analyser.getByteFrequencyData(freqBuffer);
          sampleLiveAudioSpectrum(freqBuffer, elapsedSec, smoothedLevels);
        } else {
          sampleSimulatedBreathing(elapsedSec, smoothedLevels);
        }

        const { width, height, dpr } = syncCanvasResolution(canvas);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        renderWaveformFrame(ctx, width, height, palette, smoothedLevels, 'live');
        rafId = requestAnimationFrame(tick);
      };

      rafId = requestAnimationFrame(tick);
    };

    let micInitInFlight = false;

    const initMicrophoneAnalyser = async () => {
      if (micInitInFlight || stream || audioContext) {
        return;
      }
      if (typeof navigator === 'undefined' || typeof navigator.mediaDevices?.getUserMedia !== 'function') {
        return;
      }
      const AudioCtx = getAudioContextCtor();
      if (!AudioCtx) {
        return;
      }

      micInitInFlight = true;
      try {
        const acquiredStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (cancelled || !active || reducedMotion) {
          // 若组件在等待授权期间已卸载、停用或切入减动效模式，立即释放刚拿到的音轨
          for (const track of acquiredStream.getTracks()) {
            try {
              track.stop();
            } catch {
              // 忽略音轨停止异常
            }
          }
          return;
        }
        stream = acquiredStream;

        const nextContext = new AudioCtx();
        if (cancelled || !active || reducedMotion) {
          void nextContext.close().catch(() => {});
          stopAudioAndLoop();
          return;
        }
        audioContext = nextContext;

        if (nextContext.state === 'suspended') {
          await nextContext.resume().catch(() => undefined);
          if (cancelled || !active || reducedMotion) {
            stopAudioAndLoop();
            return;
          }
        }

        const nextAnalyser = nextContext.createAnalyser();
        nextAnalyser.fftSize = ANALYSER_FFT_SIZE;
        nextAnalyser.smoothingTimeConstant = 0.72;

        const nextSource = nextContext.createMediaStreamSource(acquiredStream);
        // 仅连接至 AnalyserNode 读取频谱，绝不连入 destination 防止回声啸叫
        nextSource.connect(nextAnalyser);

        analyser = nextAnalyser;
        sourceNode = nextSource;
        freqBuffer = new Uint8Array(new ArrayBuffer(nextAnalyser.frequencyBinCount));
      } catch {
        // 用户拒绝授权、设备不可用或 AudioContext 受限时，仅释放半初始化音频资源并保持模拟呼吸频谱
        stopAudioCapture();
      } finally {
        micInitInFlight = false;
      }
    };

    const refreshMode = () => {
      if (cancelled) return;
      if (!active || reducedMotion) {
        stopAudioAndLoop();
        drawStaticSnapshot();
      } else {
        startAnimationLoop();
        void initMicrophoneAnalyser();
      }
    };

    // 监听全站亮/暗主题属性切换，实时同步 CSS 变量色值
    let themeObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.documentElement) {
      themeObserver = new MutationObserver(() => {
        palette = readWaveformPalette(canvas);
        if (!active || reducedMotion) {
          drawStaticSnapshot();
        }
      });
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'class', 'style'],
      });
    }

    // 监听容器尺寸变化以保持 DPR 清晰度
    let resizeObserver: ResizeObserver | null = null;
    const handleResize = () => {
      if (!active || reducedMotion) {
        drawStaticSnapshot();
      }
    };
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(handleResize);
      resizeObserver.observe(canvas);
    } else if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', handleResize);
    }

    // 监听系统减少动态效果偏好动态切换
    let motionQuery: MediaQueryList | null = null;
    const handleMotionChange = (event: MediaQueryListEvent) => {
      reducedMotion = event.matches;
      refreshMode();
    };
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
        if (typeof motionQuery.addEventListener === 'function') {
          motionQuery.addEventListener('change', handleMotionChange);
        }
      } catch {
        motionQuery = null;
      }
    }

    // 初始化渲染并按需开启真实音频流采样
    refreshMode();

    return () => {
      cancelled = true;
      stopAudioAndLoop();
      themeObserver?.disconnect();
      resizeObserver?.disconnect();
      if (!resizeObserver && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', handleResize);
      }
      if (motionQuery && typeof motionQuery.removeEventListener === 'function') {
        motionQuery.removeEventListener('change', handleMotionChange);
      }
    };
  }, [active]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={className}
      width={DEFAULT_WIDTH}
      height={DEFAULT_HEIGHT}
      style={className ? { display: 'block' } : { display: 'block', width: `${DEFAULT_WIDTH}px`, height: `${DEFAULT_HEIGHT}px` }}
    />
  );
}
