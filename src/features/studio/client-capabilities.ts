'use client';

import type { RagSearchHit } from '@/contracts/rag';
import { computeLocalEmbedding, cosineSimilarity } from '@/shared/lib/rag-similarity';
import type {
  EdgeChunkPayload,
  EdgeWorkerRequest,
  EdgeWorkerResponse,
} from './rag-edge.worker';

export interface BrowserAiCapabilities {
  /** 是否支持 WebGPU 硬件加速探测 */
  webgpuSupported: boolean;
  /** WebGPU 适配器描述（仅探测，未加载重权重模型） */
  webgpuAdapterName?: string;
  /** 是否支持 Web Speech API 语音识别 */
  speechRecognitionSupported: boolean;
  /** 是否支持浏览器语音合成朗读 */
  speechSynthesisSupported: boolean;
  /** 端侧局部向量检索状态 */
  edgeVectorReady: boolean;
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}

export interface SpeechRecognitionInstance {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionInstance;

function getSpeechRecognitionCtor(): SpeechRecognitionConstructor | undefined {
  if (typeof window === 'undefined') return undefined;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return win.SpeechRecognition || win.webkitSpeechRecognition;
}

/**
 * 探测当前浏览器可用的端侧 AI 与多模态交互能力（WebGPU / Web Speech API / 本地向量计算）。
 */
export async function detectBrowserAiCapabilities(): Promise<BrowserAiCapabilities> {
  const speechRecognitionSupported = Boolean(getSpeechRecognitionCtor());
  const speechSynthesisSupported = typeof window !== 'undefined' && 'speechSynthesis' in window;
  let webgpuSupported = false;
  let webgpuAdapterName: string | undefined;

  if (typeof navigator !== 'undefined' && 'gpu' in navigator) {
    try {
      const gpu = (navigator as Navigator & {
        gpu?: { requestAdapter: () => Promise<{ info?: { architecture?: string; vendor?: string } } | null> };
      }).gpu;
      const adapter = await gpu?.requestAdapter();
      if (adapter) {
        webgpuSupported = true;
        const arch = adapter.info?.architecture || adapter.info?.vendor;
        webgpuAdapterName = arch ? `WebGPU (${arch})` : 'WebGPU 就绪';
      }
    } catch {
      webgpuSupported = false;
    }
  }

  return {
    webgpuSupported,
    webgpuAdapterName,
    speechRecognitionSupported,
    speechSynthesisSupported,
    edgeVectorReady: true,
  };
}

/**
 * 启动浏览器端 Web Speech API 中文语音听写，将开发者的口述需求实时转为代码辅助提问。
 */
export function startVoiceDictation(handlers: {
  onTranscript: (text: string, isFinal: boolean) => void;
  onError: (message: string) => void;
  onEnd: () => void;
}): (() => void) | null {
  const Ctor = getSpeechRecognitionCtor();
  if (!Ctor) {
    handlers.onError('当前浏览器不支持 Web Speech 语音输入，请使用 Chrome 或 Edge 最新版。');
    return null;
  }

  const recognition = new Ctor();
  recognition.lang = 'zh-CN';
  recognition.continuous = false;
  recognition.interimResults = true;

  recognition.onresult = event => {
    let combined = '';
    let isFinal = false;
    for (let i = 0; i < event.results.length; i++) {
      const item = event.results[i];
      combined += item[0]?.transcript || '';
      if (item.isFinal) isFinal = true;
    }
    handlers.onTranscript(combined.trim(), isFinal);
  };

  recognition.onerror = event => {
    const code = event.error || 'unknown';
    const readable = code === 'not-allowed'
      ? '麦克风权限未授权，请在浏览器地址栏允许访问麦克风。'
      : code === 'no-speech'
        ? '未检测到语音输入，请重试。'
        : `语音识别中断（${code}）。`;
    handlers.onError(readable);
  };

  recognition.onend = () => {
    handlers.onEnd();
  };

  try {
    recognition.start();
    return () => {
      try {
        recognition.stop();
      } catch {
        // 忽略已结束实例的 stop 异常
      }
    };
  } catch (error) {
    handlers.onError(error instanceof Error ? error.message : '无法启动语音识别。');
    return null;
  }
}

/**
 * 调用浏览器内置 SpeechSynthesis 朗读审查结论或架构摘要。
 */
export function speakMarkdownSummary(markdown: string): boolean {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return false;
  window.speechSynthesis.cancel();
  const plain = markdown
    .replace(/```[\s\S]*?```/g, '，代码示例已省略，')
    .replace(/[#>*`|_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 420);
  if (!plain) return false;
  const utterance = new SpeechSynthesisUtterance(plain);
  utterance.lang = 'zh-CN';
  utterance.rate = 1.05;
  window.speechSynthesis.speak(utterance);
  return true;
}

export function stopSpeakingSummary() {
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
}

/** 附带端侧语义相似度的 RAG 重排命中切片 */
export type EdgeRerankedChunkResult = RagSearchHit & {
  /** 端侧 128 维特征哈希向量余弦相似度 [0, 1] */
  edgeSimilarity: number;
};

/** 端侧 Web Worker 并行语义重排执行报告 */
export interface EdgeRerankWorkerReport {
  /** 实际执行的计算引擎（独立 Web Worker 线程或主线程安全降级） */
  engine: 'web-worker' | 'main-thread-fallback';
  /** 纯向量重排耗时（毫秒） */
  elapsedMs: number;
  /** 语义哈希向量维度 */
  dimensions: number;
  /** 本次参与扫描的切片总数 */
  scannedChunks: number;
  /** 按综合得分降序排列并截断至 topK 的命中切片 */
  hits: EdgeRerankedChunkResult[];
}

/** Worker 单次计算最大允许等待时长（毫秒），超时后自动降级主线程 */
const WORKER_TIMEOUT_MS = 2000;
/** 端侧特征哈希向量固定维度 */
const EDGE_VECTOR_DIMENSIONS = 128;

interface PendingWorkerTask {
  resolve: (response: EdgeWorkerResponse) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

let workerSingleton: Worker | null = null;
let workerMessageHandler: ((event: MessageEvent<EdgeWorkerResponse>) => void) | null = null;
let workerErrorHandler: (() => void) | null = null;
let nextRequestId = 1;
const pendingWorkerTasks = new Map<number, PendingWorkerTask>();

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * 端侧向量语义重排（主线程同步版）：在浏览器端零网络往返，基于共享 128 维语义哈希向量计算即时相关性，
 * 对 RAG 召回切片执行二次协同重排并标注端侧相似度分值。
 */
export function edgeRerankRagHits(query: string, hits: RagSearchHit[]): EdgeRerankedChunkResult[] {
  const queryVec = computeLocalEmbedding(query);
  return hits
    .map(hit => {
      const targetVec = computeLocalEmbedding(`${hit.filePath} ${hit.symbolName || ''} ${hit.snippet.slice(0, 600)}`);
      const edgeSimilarity = Number(cosineSimilarity(queryVec, targetVec).toFixed(4));
      return {
        ...hit,
        edgeSimilarity,
      };
    })
    .sort((a, b) => (b.rrfScore + b.edgeSimilarity * 0.25) - (a.rrfScore + a.edgeSimilarity * 0.25));
}

/**
 * 主动销毁复用的端侧语义计算 Web Worker 单例，并释放所有在途请求与定时器。
 * 建议在工作台卸载或会话切换时调用，防止后台线程持续占用资源。
 */
export function disposeEdgeRerankWorker(): void {
  for (const [reqId, task] of pendingWorkerTasks.entries()) {
    clearTimeout(task.timer);
    pendingWorkerTasks.delete(reqId);
    task.reject(new Error('端侧语义 Worker 已释放'));
  }

  if (workerSingleton) {
    const target = workerSingleton;
    workerSingleton = null;

    if (typeof target.removeEventListener === 'function') {
      if (workerMessageHandler) {
        target.removeEventListener('message', workerMessageHandler);
      }
      if (workerErrorHandler) {
        target.removeEventListener('error', workerErrorHandler);
        target.removeEventListener('messageerror', workerErrorHandler);
      }
    } else {
      target.onmessage = null;
      target.onerror = null;
    }

    workerMessageHandler = null;
    workerErrorHandler = null;

    try {
      target.terminate();
    } catch {
      // 忽略重复终止 Worker 的异常
    }
  }
}

/**
 * 获取或懒加载全局复用的 Module Web Worker 实例。
 * 若当前处于 SSR、Node 测试环境或构造 Worker 失败，返回 null 交由上层无声降级。
 */
function getOrCreateEdgeWorker(): Worker | null {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') {
    return null;
  }
  if (workerSingleton) {
    return workerSingleton;
  }

  try {
    const worker = new Worker(new URL('./rag-edge.worker.ts', import.meta.url), {
      type: 'module',
    });

    const onMessage = (event: MessageEvent<EdgeWorkerResponse>) => {
      const data = event.data;
      if (!data || typeof data.requestId !== 'number') return;

      const pending = pendingWorkerTasks.get(data.requestId);
      if (!pending) return;

      clearTimeout(pending.timer);
      pendingWorkerTasks.delete(data.requestId);

      if (data.error) {
        pending.reject(new Error(data.error));
        return;
      }
      pending.resolve(data);
    };

    const onError = () => {
      // 后台脚本加载异常或执行崩溃时立即清空单例，促使当前及后续任务安全降级
      disposeEdgeRerankWorker();
    };

    if (typeof worker.addEventListener === 'function') {
      worker.addEventListener('message', onMessage);
      worker.addEventListener('error', onError);
      worker.addEventListener('messageerror', onError);
    } else {
      worker.onmessage = onMessage;
      worker.onerror = onError;
    }

    workerSingleton = worker;
    workerMessageHandler = onMessage;
    workerErrorHandler = onError;
    return worker;
  } catch {
    workerSingleton = null;
    return null;
  }
}

function dispatchToWorker(worker: Worker, request: EdgeWorkerRequest): Promise<EdgeWorkerResponse> {
  return new Promise<EdgeWorkerResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingWorkerTasks.delete(request.requestId);
      // 超过 2000ms 未响应则终止疑似阻塞的 Worker 实例，防止后续任务继续等待
      disposeEdgeRerankWorker();
      reject(new Error(`端侧语义 Worker 响应超时（>${WORKER_TIMEOUT_MS}ms）`));
    }, WORKER_TIMEOUT_MS);

    pendingWorkerTasks.set(request.requestId, { resolve, reject, timer });

    try {
      worker.postMessage(request);
    } catch (error) {
      clearTimeout(timer);
      pendingWorkerTasks.delete(request.requestId);
      reject(error instanceof Error ? error : new Error('向端侧 Worker 发送消息失败'));
    }
  });
}

function mapWorkerResultsToHits(
  chunks: readonly RagSearchHit[],
  results: EdgeWorkerResponse['results'],
  limit: number,
): EdgeRerankedChunkResult[] {
  if (!Array.isArray(results) || results.length === 0 || limit <= 0) {
    return [];
  }

  const byId = new Map<string, RagSearchHit>();
  for (const chunk of chunks) {
    byId.set(chunk.chunkId, chunk);
  }

  const mapped: EdgeRerankedChunkResult[] = [];
  for (const item of results) {
    const original =
      typeof item.index === 'number' && item.index >= 0 && item.index < chunks.length
        ? chunks[item.index]
        : byId.get(item.chunkId);
    if (!original) continue;

    mapped.push({
      ...original,
      edgeSimilarity:
        typeof item.edgeSimilarity === 'number' && Number.isFinite(item.edgeSimilarity)
          ? item.edgeSimilarity
          : 0,
    });

    if (mapped.length >= limit) break;
  }
  return mapped;
}

function runMainThreadFallback(
  query: string,
  chunks: readonly RagSearchHit[],
  topK: number,
): EdgeRerankWorkerReport {
  const startedAt = nowMs();
  const reranked = edgeRerankRagHits(query, [...chunks]).slice(0, topK);
  const elapsedMs = Number(Math.max(0, nowMs() - startedAt).toFixed(3));

  return {
    engine: 'main-thread-fallback',
    elapsedMs,
    dimensions: EDGE_VECTOR_DIMENSIONS,
    scannedChunks: chunks.length,
    hits: reranked,
  };
}

/**
 * 端侧向量语义重排（Web Worker 异步并行版）：
 * 优先复用独立 Module Web Worker 线程完成 128 维向量计算，避免阻塞 UI 主线程；
 * 若处于 SSR/Node 环境、浏览器不支持 Worker 或执行超时（2000ms），自动无声降级为主线程同步重排。
 */
export async function edgeRerankRagHitsWorker(
  query: string,
  chunks: readonly RagSearchHit[],
  topK = 6,
): Promise<EdgeRerankWorkerReport> {
  const safeChunks = Array.isArray(chunks) ? chunks : [];
  const normalizedTopK = Number.isFinite(topK) ? Math.max(0, Math.floor(topK)) : 6;

  const worker = getOrCreateEdgeWorker();
  if (!worker) {
    return runMainThreadFallback(query, safeChunks, normalizedTopK);
  }

  const requestId = nextRequestId;
  nextRequestId += 1;

  const payloads: EdgeChunkPayload[] = safeChunks.map(hit => ({
    chunkId: hit.chunkId,
    filePath: hit.filePath,
    symbolName: hit.symbolName || '',
    snippet: (hit.snippet || '').slice(0, 600),
    rrfScore: Number.isFinite(hit.rrfScore) ? hit.rrfScore : 0,
  }));

  const request: EdgeWorkerRequest = {
    requestId,
    query,
    chunks: payloads,
    topK: normalizedTopK,
  };

  try {
    const response = await dispatchToWorker(worker, request);
    const hits = mapWorkerResultsToHits(safeChunks, response.results, normalizedTopK);
    return {
      engine: 'web-worker',
      elapsedMs:
        typeof response.elapsedMs === 'number' && Number.isFinite(response.elapsedMs)
          ? Number(Math.max(0, response.elapsedMs).toFixed(3))
          : 0,
      dimensions:
        typeof response.dimensions === 'number' && response.dimensions > 0
          ? response.dimensions
          : EDGE_VECTOR_DIMENSIONS,
      scannedChunks:
        typeof response.scannedChunks === 'number' && response.scannedChunks >= 0
          ? response.scannedChunks
          : safeChunks.length,
      hits,
    };
  } catch {
    return runMainThreadFallback(query, safeChunks, normalizedTopK);
  }
}
