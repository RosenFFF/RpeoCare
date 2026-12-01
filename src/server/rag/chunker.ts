import type { CodeChunk, CodeChunkKind } from '../../contracts/rag';
import type { StudioProjectFile } from '../../contracts/studio';
import { computeLocalEmbedding } from '../../shared/lib/rag-similarity';

/**
 * 代码语义分块器：根据文件语言与语法结构（路由、导出函数、类定义、Markdown 标题）
 * 将代码文件切分为带有精确起止行号与符号名称的检索切片。
 */

interface RawBoundary {
  line: number;
  symbolName: string;
}

export function inferChunkKind(filePath: string): CodeChunkKind {
  const lower = filePath.toLowerCase();
  if (lower.includes('/api/') || lower.includes('route.') || lower.includes('router')) return 'route';
  if (lower.includes('/components/') || lower.endsWith('.tsx') || lower.endsWith('.jsx')) return 'component';
  if (lower.includes('/services/') || lower.includes('/lib/') || lower.includes('/security/')) return 'service';
  if (lower.includes('model') || lower.includes('schema') || lower.includes('contract')) return 'model';
  if (lower.includes('test') || lower.includes('spec')) return 'test';
  if (lower.endsWith('.md') || lower.endsWith('.mdx')) return 'doc';
  if (lower.endsWith('.json') || lower.endsWith('.toml') || lower.endsWith('.yml') || lower.endsWith('.yaml')) return 'config';
  return 'module';
}

function detectBoundaries(lines: string[], language: string): RawBoundary[] {
  const boundaries: RawBoundary[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (language === 'typescript' || language === 'javascript') {
      const m = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|interface|type|const)\s+([A-Za-z0-9_]+)/.exec(line.trim());
      if (m) boundaries.push({ line: i + 1, symbolName: m[1] });
    } else if (language === 'python') {
      const dec = /^@(?:router|app)\.(get|post|put|patch|delete)\(["']([^"']+)["']/.exec(line.trim());
      if (dec) {
        boundaries.push({ line: i + 1, symbolName: `${dec[1].toUpperCase()} ${dec[2]}` });
        continue;
      }
      const py = /^(?:async\s+)?(?:def|class)\s+([A-Za-z0-9_]+)/.exec(line.trim());
      if (py) boundaries.push({ line: i + 1, symbolName: py[1] });
    } else if (language === 'go' || language === 'rust' || language === 'java') {
      const patterns = {
        go: /^(?:type\s+|func\s+(?:\([^)]*\)\s*)?)(\w+)/,
        rust: /^(?:(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+|impl(?:<[^>]+>)?\s+)(\w+)/,
        java: /^public\s+(?:(?:abstract|final|static|synchronized)\s+)*(?:class\s+|[\w<>[\],.?]+\s+)?(\w+)\s*(?:[({<]|extends|implements)/,
      };
      const match = patterns[language].exec(line.trim());
      if (match) boundaries.push({ line: i + 1, symbolName: match[1] });
    } else if (language === 'markdown') {
      const md = /^#{1,3}\s+(.+)$/.exec(line.trim());
      if (md) boundaries.push({ line: i + 1, symbolName: md[1].slice(0, 48) });
    }
  }
  return boundaries;
}

/**
 * 将单个工程文件切分为 1 个或多个结构化 CodeChunk，并附带向量表示。
 */
export function chunkProjectFile(
  file: StudioProjectFile,
  repoUrl: string,
  commitSha: string,
): CodeChunk[] {
  const lines = file.content.split(/\r?\n/);
  const kind = inferChunkKind(file.path);
  const boundaries = detectBoundaries(lines, file.language);
  const chunks: CodeChunk[] = [];

  if (boundaries.length <= 1 || (lines.length <= 45 && !['go', 'rust', 'java'].includes(file.language))) {
    // 若文件较短或仅有单个边界，保留整文件为一个高内聚切片
    const symbolName = boundaries[0]?.symbolName || file.path.split('/').pop() || file.path;
    const content = lines.join('\n').trim();
    if (!content) return [];
    chunks.push({
      id: `${file.path}:1-${lines.length}`,
      repoUrl,
      commitSha,
      filePath: file.path,
      language: file.language,
      symbolName,
      kind,
      startLine: 1,
      endLine: lines.length,
      content,
      vector: computeLocalEmbedding(`${file.path} ${symbolName}\n${content}`),
      vectorSource: 'hash-embedding',
    });
    return chunks;
  }

  // 若第一个边界之前有重要 import/头部定义，先收集头部块
  if (boundaries[0].line > 4) {
    const headerContent = lines.slice(0, boundaries[0].line - 1).join('\n').trim();
    if (headerContent.length > 20) {
      chunks.push({
        id: `${file.path}:1-${boundaries[0].line - 1}`,
        repoUrl,
        commitSha,
        filePath: file.path,
        language: file.language,
        symbolName: 'imports & module header',
        kind,
        startLine: 1,
        endLine: boundaries[0].line - 1,
        content: headerContent,
        vector: computeLocalEmbedding(`${file.path} header\n${headerContent}`),
        vectorSource: 'hash-embedding',
      });
    }
  }

  for (let i = 0; i < boundaries.length; i += 1) {
    const start = i === 0 && !chunks.length ? 1 : boundaries[i].line;
    const end = i + 1 < boundaries.length ? boundaries[i + 1].line - 1 : lines.length;
    const sliceText = lines.slice(start - 1, end).join('\n').trim();
    if (!sliceText) continue;

    // 过长块按 45 行上限二次窗口切分，避免语义稀释
    if (end - start + 1 > 55) {
      for (let subStart = start; subStart <= end; subStart += 40) {
        const subEnd = Math.min(end, subStart + 44);
        const subText = lines.slice(subStart - 1, subEnd).join('\n').trim();
        if (!subText) continue;
        chunks.push({
          id: `${file.path}:${subStart}-${subEnd}`,
          repoUrl,
          commitSha,
          filePath: file.path,
          language: file.language,
          symbolName: boundaries[i].symbolName,
          kind,
          startLine: subStart,
          endLine: subEnd,
          content: subText,
          vector: computeLocalEmbedding(`${file.path} ${boundaries[i].symbolName}\n${subText}`),
          vectorSource: 'hash-embedding',
        });
      }
    } else {
      chunks.push({
        id: `${file.path}:${start}-${end}`,
        repoUrl,
        commitSha,
        filePath: file.path,
        language: file.language,
        symbolName: boundaries[i].symbolName,
        kind,
        startLine: start,
        endLine: end,
        content: sliceText,
        vector: computeLocalEmbedding(`${file.path} ${boundaries[i].symbolName}\n${sliceText}`),
        vectorSource: 'hash-embedding',
      });
    }
  }

  return chunks;
}
