/**
 * CodeStudio 浏览器端并行语义计算内核（Web Worker）。
 *
 * 设计约束：
 * 1. 完全自包含、零 `src/server/*` 与零外部跨包导入，避免 Turbopack Worker 打包路径陷阱。
 * 2. 算法与 `@/shared/lib/rag-similarity` 保持数值等价：128 维确定性特征哈希向量 + L2 归一化 + 余弦相似度。
 * 3. 接收主线程发来的检索切片载荷，在后台线程并行计算端侧语义相似度并按综合得分降序截断返回。
 */

/** 语义向量固定维度 */
const VECTOR_DIMENSIONS = 128;

/** 端侧综合重排时语义相似度的加权系数（与主线程同步重排保持一致） */
const EDGE_SIMILARITY_WEIGHT = 0.25;

/** 中文研发高频意图词到英文代码标识符的跨语言检索扩展映射 */
const ZH_CODE_EXPANSION: Record<string, string[]> = {
  '认证': ['auth', 'login', 'session', 'token', 'jwt', 'oauth', 'cookie'],
  '登录': ['login', 'auth', 'session', 'password', 'signin', 'verify'],
  '权限': ['permission', 'role', 'rbac', 'authorize', 'guard', 'admin'],
  '安全': ['security', 'sanitize', 'escape', 'sql', 'xss', 'csrf', 'secret', 'guard', 'validate'],
  '漏洞': ['vulnerability', 'injection', 'xss', 'unsafe', 'risk', 'leak'],
  '接口': ['api', 'route', 'endpoint', 'handler', 'get', 'post', 'request', 'response'],
  '路由': ['route', 'router', 'endpoint', 'path', 'middleware'],
  '数据库': ['db', 'sqlite', 'sql', 'database', 'query', 'store', 'table', 'select'],
  '缓存': ['cache', 'redis', 'ttl', 'memo', 'store'],
  '测试': ['test', 'spec', 'assert', 'expect', 'mock', 'pytest', 'vitest'],
  '任务': ['task', 'job', 'queue', 'worker', 'status', 'create'],
  '用户': ['user', 'account', 'profile', 'owner', 'member'],
  '架构': ['architecture', 'service', 'layer', 'module', 'import', 'dependency'],
  '配置': ['config', 'env', 'settings', 'package', 'pyproject'],
  '错误处理': ['error', 'catch', 'throw', 'status', 'exception', 'fallback'],
};

/**
 * 主线程发送给 Worker 的单个代码切片精简载荷。
 */
export interface EdgeChunkPayload {
  /** 切片唯一标识（对应 RagSearchHit.chunkId） */
  chunkId?: string;
  /** 切片备用标识（兼容 CodeChunk.id） */
  id?: string;
  /** 代码文件相对路径 */
  filePath: string;
  /** 提取的代码符号名（函数/类/导出标识等） */
  symbolName?: string;
  /** 代码片段正文（对应 RagSearchHit.snippet） */
  snippet?: string;
  /** 切片完整内容（兼容 CodeChunk.content） */
  content?: string;
  /** 服务端混合检索初始 RRF 分值 */
  rrfScore?: number;
}

/**
 * 主线程发送至 Worker 的语义重排请求消息体。
 */
export interface EdgeWorkerRequest {
  /** 单次请求递增编号，用于主线程 Promise 并发映射 */
  requestId: number;
  /** 用户检索查询词 */
  query: string;
  /** 待重排的代码切片列表 */
  chunks: EdgeChunkPayload[];
  /** 可选截断条数（未指定时保留全部切片） */
  topK?: number;
}

/**
 * Worker 计算出的单条重排结果条目。
 */
export interface EdgeWorkerResultItem {
  /** 原始输入切片数组下标，便于主线程 O(1) 还原完整切片对象 */
  index: number;
  /** 切片唯一标识 */
  chunkId: string;
  /** 端侧 128 维语义余弦相似度 [0, 1] */
  edgeSimilarity: number;
  /** 综合排序得分（rrfScore + edgeSimilarity * 0.25） */
  score: number;
}

/**
 * Worker 返回给主线程的重排响应消息体。
 */
export interface EdgeWorkerResponse {
  /** 与请求一一对应的编号 */
  requestId: number;
  /** 纯向量重排耗时（毫秒） */
  elapsedMs: number;
  /** 语义哈希向量维度（固定为 128） */
  dimensions: number;
  /** 本次实际扫描的切片总数 */
  scannedChunks: number;
  /** 按 score 降序排列并截断后的重排结果 */
  results: EdgeWorkerResultItem[];
  /** 发生异常时的可读错误信息（正常完成时为 undefined） */
  error?: string;
}

/** 浏览器 DedicatedWorker 全局上下文最小安全接口（不依赖 tsconfig webworker lib） */
interface DedicatedWorkerScopeLike {
  onmessage: ((event: MessageEvent<EdgeWorkerRequest>) => void) | null;
  postMessage: (message: EdgeWorkerResponse) => void;
  addEventListener: (
    type: 'message',
    listener: (event: MessageEvent<EdgeWorkerRequest>) => void,
  ) => void;
}

/** 获取高精度毫秒时间戳，兼容不支持 performance.now 的边界环境 */
function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/** 32 位 FNV-1a 确定性哈希函数 */
function fnv1aHash(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash | 0;
}

/**
 * 将中英文查询与驼峰/下划线代码标识符切分为规范化词元。
 */
function tokenizeCodeText(text: string): string[] {
  const tokens: string[] = [];
  const lower = text.toLowerCase();

  // 1. 匹配中文研发意图词并补充英文工程词元
  for (const [zh, enTerms] of Object.entries(ZH_CODE_EXPANSION)) {
    if (lower.includes(zh)) {
      tokens.push(...enTerms);
    }
  }

  // 2. 拆解驼峰命名（如 getUserTasks -> get User Tasks）与常见符号分隔符
  const normalized = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_\-./\\:(){}[\]<>,;'"`+=*!?@#%^&|~]+/g, ' ')
    .toLowerCase();

  for (const raw of normalized.split(/\s+/)) {
    const word = raw.trim();
    if (word.length >= 2 && word.length <= 48) {
      tokens.push(word);
    }
  }

  // 3. 保留完整英文标识符以强化精确匹配权重
  for (const ident of lower.matchAll(/[a-z][a-z0-9_]{2,32}/g)) {
    tokens.push(ident[0]);
  }

  // 4. 提取连续中文片段及其 2-gram 子串以支持中文注释/文档匹配
  for (const zhRun of lower.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const segment = zhRun[0];
    tokens.push(segment);
    for (let i = 0; i <= segment.length - 2; i += 1) {
      tokens.push(segment.slice(i, i + 2));
    }
  }

  return tokens;
}

/**
 * 基于 FNV-1a 双重特征哈希投影生成 128 维 L2 归一化语义向量。
 */
function computeLocalEmbedding(text: string): number[] {
  const vec = new Float64Array(VECTOR_DIMENSIONS);
  const tokens = tokenizeCodeText(text);
  if (!tokens.length) return Array.from(vec);

  for (const token of tokens) {
    const h1 = fnv1aHash(token, 2166136261);
    const h2 = fnv1aHash(token, 16777619);

    const idx1 = Math.abs(h1) % VECTOR_DIMENSIONS;
    const sign1 = (h1 & 1) === 0 ? 1 : -1;
    vec[idx1] += sign1 * 1.0;

    const idx2 = Math.abs(h2) % VECTOR_DIMENSIONS;
    const sign2 = (h2 & 1) === 0 ? 1 : -1;
    vec[idx2] += sign2 * 0.65;

    // 3-gram 子词投影增强代码前缀与词形变化相似度
    if (token.length >= 4) {
      for (let i = 0; i <= token.length - 3; i += 1) {
        const gram = token.slice(i, i + 3);
        const hg = fnv1aHash(gram, 0x811c9dc5);
        vec[Math.abs(hg) % VECTOR_DIMENSIONS] += ((hg & 1) === 0 ? 1 : -1) * 0.3;
      }
    }
  }

  let norm = 0;
  for (let i = 0; i < VECTOR_DIMENSIONS; i += 1) {
    norm += vec[i] * vec[i];
  }
  const mag = Math.sqrt(norm);
  if (mag === 0) return Array.from(vec);

  const normalized = new Array<number>(VECTOR_DIMENSIONS);
  for (let i = 0; i < VECTOR_DIMENSIONS; i += 1) {
    normalized[i] = Number((vec[i] / mag).toFixed(6));
  }
  return normalized;
}

/**
 * 计算两个同维向量的非负余弦相似度 [0, 1]。
 */
function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : Math.max(0, Math.min(1, dot / denom));
}

/**
 * 执行单次端侧向量语义重排，并精准测算纯向量检索计算耗时。
 */
export function executeEdgeRerank(request: EdgeWorkerRequest): EdgeWorkerResponse {
  const chunks = Array.isArray(request.chunks) ? request.chunks : [];
  const query = typeof request.query === 'string' ? request.query : '';
  const hasExplicitTopK = typeof request.topK === 'number' && Number.isFinite(request.topK);
  const topK = hasExplicitTopK ? Math.max(0, Math.floor(request.topK as number)) : chunks.length;

  const startedAt = nowMs();

  const queryVec = computeLocalEmbedding(query);
  const scored: EdgeWorkerResultItem[] = chunks.map((chunk, index) => {
    const bodyText = (chunk.snippet ?? chunk.content ?? '').slice(0, 600);
    const targetVec = computeLocalEmbedding(`${chunk.filePath || ''} ${chunk.symbolName || ''} ${bodyText}`);
    const edgeSimilarity = Number(cosineSimilarity(queryVec, targetVec).toFixed(4));
    const baseRrf = typeof chunk.rrfScore === 'number' && Number.isFinite(chunk.rrfScore) ? chunk.rrfScore : 0;
    const score = Number((baseRrf + edgeSimilarity * EDGE_SIMILARITY_WEIGHT).toFixed(6));

    return {
      index,
      chunkId: chunk.chunkId ?? chunk.id ?? String(index),
      edgeSimilarity,
      score,
    };
  });

  scored.sort((a, b) => b.score - a.score);
  const results = topK < scored.length ? scored.slice(0, topK) : scored;

  const elapsedMs = Number(Math.max(0, nowMs() - startedAt).toFixed(3));

  return {
    requestId: request.requestId,
    elapsedMs,
    dimensions: VECTOR_DIMENSIONS,
    scannedChunks: chunks.length,
    results,
  };
}

// 仅在浏览器 Worker 线程上下文内注册消息监听，SSR/Node 导入时保持零副作用
const workerScope = typeof self !== 'undefined' && typeof (self as { window?: unknown }).window === 'undefined'
  ? (self as unknown as DedicatedWorkerScopeLike)
  : null;

if (workerScope && typeof workerScope.addEventListener === 'function') {
  workerScope.addEventListener('message', (event: MessageEvent<EdgeWorkerRequest>) => {
    const payload = event.data;
    if (!payload || typeof payload.requestId !== 'number') return;

    try {
      const response = executeEdgeRerank(payload);
      workerScope.postMessage(response);
    } catch (error) {
      workerScope.postMessage({
        requestId: payload.requestId,
        elapsedMs: 0,
        dimensions: VECTOR_DIMENSIONS,
        scannedChunks: Array.isArray(payload.chunks) ? payload.chunks.length : 0,
        results: [],
        error: error instanceof Error ? error.message : 'Worker 向量重排执行异常',
      });
    }
  });
}
