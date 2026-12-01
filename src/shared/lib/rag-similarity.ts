/**
 * 前后端共用的轻量文本向量化与余弦相似度计算纯函数。
 * 服务端 RAG 索引与浏览器端本地语义重排共用此实现，避免逻辑重复。
 */

const VECTOR_DIMENSIONS = 128;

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
 * 将中英文与驼峰/下划线代码标识符切分为规范化检索词元。
 */
export function tokenizeCodeText(text: string): string[] {
  const tokens: string[] = [];
  const lower = text.toLowerCase();

  // 1. 匹配中文意图词扩展
  for (const [zh, enTerms] of Object.entries(ZH_CODE_EXPANSION)) {
    if (lower.includes(zh)) {
      tokens.push(...enTerms);
    }
  }

  // 2. 拆解驼峰命名（如 getUserTasks -> get User Tasks）与下划线命名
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

  // 3. 保留原始完整标识符片段以强化精确匹配
  for (const ident of lower.matchAll(/[a-z][a-z0-9_]{2,32}/g)) {
    tokens.push(ident[0]);
  }

  // 4. 提取连续中文 2-gram 词组以支持中文文档片段检索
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
 * 使用确定性特征哈希投影生成 128 维 L2 归一化语义特征向量。
 * 同时覆盖词元、2-gram 字符子串以容忍拼写与词形变化。
 */
export function computeLocalEmbedding(text: string): number[] {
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

    // 3-gram 子词投影增强代码前缀/词根相似度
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

/** 计算两个同维度向量的余弦相似度（输入已做 L2 归一化时等价于点积） */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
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

function fnv1aHash(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash | 0;
}
