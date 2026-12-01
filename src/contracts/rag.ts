/**
 * Codebase RAG（代码库检索增强生成）前后端共享类型定义。
 */

/** 代码切片的语义类型 */
export type CodeChunkKind = 'route' | 'component' | 'service' | 'model' | 'test' | 'config' | 'doc' | 'module';

/** 代码库索引中的单个结构化切片 */
export interface CodeChunk {
  id: string;
  repoUrl: string;
  commitSha: string;
  filePath: string;
  language: string;
  symbolName: string;
  kind: CodeChunkKind;
  startLine: number;
  endLine: number;
  content: string;
  /** 用于本地/端侧语义相似度计算的 L2 归一化向量 */
  vector: number[];
  vectorSource: 'hash-embedding' | 'remote-embedding';
}

/** 混合检索单条命中结果与可解释分数 */
export interface RagSearchHit {
  chunkId: string;
  filePath: string;
  language: string;
  symbolName: string;
  kind: CodeChunkKind;
  startLine: number;
  endLine: number;
  snippet: string;
  bm25Score: number;
  vectorScore: number;
  rrfScore: number;
  matchedTerms: string[];
}

/** 代码库 RAG 索引状态摘要 */
export interface RagIndexSummary {
  chunkerVersion?: number;
  repoUrl: string;
  fullName: string;
  commitSha: string;
  fileCount: number;
  chunkCount: number;
  languages: Record<string, number>;
  vectorSource: 'hash-embedding' | 'remote-embedding';
  indexedAt: string;
}

/** RAG 检索全链路追踪信息（用于前端溯源面板展示） */
export interface RagQueryTrace {
  query: string;
  totalChunks: number;
  elapsedMs: number;
  strategy: 'hybrid-bm25-vector-rrf';
  vectorSource: 'hash-embedding' | 'remote-embedding';
  hits: RagSearchHit[];
}
