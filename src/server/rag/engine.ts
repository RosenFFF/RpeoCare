import { cachedSchema } from '../audit/schema';
import type { CodeChunk, RagIndexSummary, RagQueryTrace, RagSearchHit } from '../../contracts/rag';
import type { StudioProjectFile } from '../../contracts/studio';
import { computeLocalEmbedding, cosineSimilarity, tokenizeCodeText } from '../../shared/lib/rag-similarity';
import { workbenchDb } from '../workbench/store';
import { chunkProjectFile } from './chunker';

/**
 * Codebase RAG 混合检索引擎（SQLite 持久化切片索引 + BM25 词法打分 + 向量余弦相似度 + RRF 融合排序）。
 */

const CHUNKER_VERSION = 2;

const ensureRagTables = cachedSchema(workbenchDb, database => {
  database.exec(`
    CREATE TABLE IF NOT EXISTS rag_index_meta (
      owner TEXT NOT NULL,
      repo_url TEXT NOT NULL,
      full_name TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      summary_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (owner, repo_url)
    );
    CREATE TABLE IF NOT EXISTS rag_chunks (
      owner TEXT NOT NULL,
      repo_url TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      chunk_id TEXT NOT NULL,
      state_json TEXT NOT NULL,
      PRIMARY KEY (owner, repo_url, commit_sha, chunk_id)
    );
    CREATE INDEX IF NOT EXISTS rag_chunks_lookup ON rag_chunks(owner, repo_url, commit_sha);
  `);
});

export function getRagIndexSummary(owner: string, repoUrl: string): RagIndexSummary | null {
  const database = ensureRagTables();
  const row = database
    .prepare('SELECT summary_json FROM rag_index_meta WHERE owner = ? AND repo_url = ?')
    .get(owner, repoUrl) as { summary_json: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.summary_json) as RagIndexSummary;
  } catch {
    return null;
  }
}

export function listRagChunks(owner: string, repoUrl: string, commitSha: string): CodeChunk[] {
  const database = ensureRagTables();
  const rows = database
    .prepare('SELECT state_json FROM rag_chunks WHERE owner = ? AND repo_url = ? AND commit_sha = ?')
    .all(owner, repoUrl, commitSha) as { state_json: string }[];
  return rows.map((row) => JSON.parse(row.state_json) as CodeChunk);
}

/**
 * 为指定工程快照构建（或按提交号复用）Codebase RAG 索引。
 */
export function buildOrGetRagIndex(input: {
  owner: string;
  repoUrl: string;
  fullName: string;
  commitSha: string;
  files: StudioProjectFile[];
  forceRebuild?: boolean;
}): { summary: RagIndexSummary; chunks: CodeChunk[] } {
  const existing = !input.forceRebuild ? getRagIndexSummary(input.owner, input.repoUrl) : null;
  if (existing?.chunkerVersion === CHUNKER_VERSION && existing.commitSha === input.commitSha && existing.fileCount === input.files.length && existing.chunkCount > 0) {
    const cached = listRagChunks(input.owner, input.repoUrl, input.commitSha);
    if (cached.length > 0) return { summary: existing, chunks: cached };
  }

  const chunks: CodeChunk[] = [];
  const languages: Record<string, number> = {};
  for (const file of input.files) {
    languages[file.language] = (languages[file.language] || 0) + 1;
    chunks.push(...chunkProjectFile(file, input.repoUrl, input.commitSha));
  }

  const summary: RagIndexSummary = {
    chunkerVersion: CHUNKER_VERSION,
    repoUrl: input.repoUrl,
    fullName: input.fullName,
    commitSha: input.commitSha,
    fileCount: input.files.length,
    chunkCount: chunks.length,
    languages,
    vectorSource: 'hash-embedding',
    indexedAt: new Date().toISOString(),
  };

  const database = ensureRagTables();
  database.exec('BEGIN IMMEDIATE');
  try {
    database
      .prepare('DELETE FROM rag_chunks WHERE owner = ? AND repo_url = ?')
      .run(input.owner, input.repoUrl);
    const insert = database.prepare(
      'INSERT INTO rag_chunks (owner, repo_url, commit_sha, chunk_id, state_json) VALUES (?, ?, ?, ?, ?)',
    );
    for (const chunk of chunks) {
      insert.run(input.owner, input.repoUrl, input.commitSha, chunk.id, JSON.stringify(chunk));
    }
    database
      .prepare(
        `INSERT INTO rag_index_meta (owner, repo_url, full_name, commit_sha, summary_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner, repo_url) DO UPDATE SET full_name=excluded.full_name, commit_sha=excluded.commit_sha, summary_json=excluded.summary_json, updated_at=excluded.updated_at`,
      )
      .run(input.owner, input.repoUrl, input.fullName, input.commitSha, JSON.stringify(summary), summary.indexedAt);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }

  return { summary, chunks };
}

/**
 * 在代码切片集合上执行混合检索（BM25 词法打分 + 向量余弦相似度 + RRF 倒数排名融合）。
 */
export function searchChunksHybrid(chunks: CodeChunk[], query: string, topK = 6): RagQueryTrace {
  const started = Date.now();
  const queryTokens = Array.from(new Set(tokenizeCodeText(query)));
  const queryVector = computeLocalEmbedding(query);

  if (chunks.length === 0) {
    return {
      query,
      totalChunks: 0,
      elapsedMs: Date.now() - started,
      strategy: 'hybrid-bm25-vector-rrf',
      vectorSource: 'hash-embedding',
      hits: [],
    };
  }

  // 构建文档频率表以计算 IDF
  const docTokensList = chunks.map((chunk) => {
    const bodyTokens = tokenizeCodeText(chunk.content);
    const symbolTokens = tokenizeCodeText(`${chunk.filePath} ${chunk.symbolName}`);
    const freq = new Map<string, number>();
    for (const token of bodyTokens) freq.set(token, (freq.get(token) || 0) + 1);
    for (const token of symbolTokens) freq.set(token, (freq.get(token) || 0) + 2.5);
    return { freq, length: bodyTokens.length + symbolTokens.length * 2.5 };
  });

  const avgDocLen = docTokensList.reduce((acc, item) => acc + item.length, 0) / Math.max(1, docTokensList.length);
  const df = new Map<string, number>();
  for (const token of queryTokens) {
    let count = 0;
    for (const doc of docTokensList) {
      if (doc.freq.has(token)) count += 1;
    }
    df.set(token, count);
  }

  const k1 = 1.5;
  const b = 0.75;
  const scored = chunks.map((chunk, idx) => {
    const doc = docTokensList[idx];
    let bm25 = 0;
    const matchedTerms: string[] = [];

    for (const token of queryTokens) {
      const tf = doc.freq.get(token) || 0;
      if (tf === 0) continue;
      matchedTerms.push(token);
      const docFreq = df.get(token) || 0;
      const idf = Math.log(1 + (chunks.length - docFreq + 0.5) / (docFreq + 0.5));
      const denom = tf + k1 * (1 - b + b * (doc.length / Math.max(1, avgDocLen)));
      bm25 += idf * ((tf * (k1 + 1)) / denom);
    }

    const vectorScore = cosineSimilarity(queryVector, chunk.vector);
    return { chunk, bm25Score: bm25, vectorScore, matchedTerms };
  });

  // 按 BM25 和 Vector 分别排序后使用 RRF (Reciprocal Rank Fusion) 融合
  const byBm25 = [...scored].sort((a, bItem) => bItem.bm25Score - a.bm25Score);
  const byVec = [...scored].sort((a, bItem) => bItem.vectorScore - a.vectorScore);
  const bm25Rank = new Map(byBm25.map((item, idx) => [item.chunk.id, idx + 1]));
  const vecRank = new Map(byVec.map((item, idx) => [item.chunk.id, idx + 1]));

  const rrfConstant = 60;
  const hits: RagSearchHit[] = scored
    .map((item) => {
      const r1 = bm25Rank.get(item.chunk.id) || chunks.length;
      const r2 = vecRank.get(item.chunk.id) || chunks.length;
      const rrfScore = 1 / (rrfConstant + r1) + 1 / (rrfConstant + r2);
      return {
        chunkId: item.chunk.id,
        filePath: item.chunk.filePath,
        language: item.chunk.language,
        symbolName: item.chunk.symbolName,
        kind: item.chunk.kind,
        startLine: item.chunk.startLine,
        endLine: item.chunk.endLine,
        snippet: item.chunk.content.slice(0, 750),
        bm25Score: Number(item.bm25Score.toFixed(4)),
        vectorScore: Number(item.vectorScore.toFixed(4)),
        rrfScore: Number(rrfScore.toFixed(5)),
        matchedTerms: item.matchedTerms.slice(0, 8),
      };
    })
    .sort((a, bItem) => bItem.rrfScore - a.rrfScore)
    .slice(0, topK);

  return {
    query,
    totalChunks: chunks.length,
    elapsedMs: Date.now() - started,
    strategy: 'hybrid-bm25-vector-rrf',
    vectorSource: chunks[0]?.vectorSource || 'hash-embedding',
    hits,
  };
}
