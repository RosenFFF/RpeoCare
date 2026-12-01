'use client';

import { useEffect, useId, useState } from 'react';
import { Code2, Download, Eye, RefreshCw } from 'lucide-react';

interface MermaidDiagramProps {
  /** Mermaid 图表源码（如 flowchart TD 或 sequenceDiagram） */
  code: string;
  /** 图表标题 */
  title?: string;
}

/**
 * 清理 Mermaid 源码中可能导致解析中断的高风险格式（例如去掉外层围栏）。
 */
function normalizeMermaidSource(raw: string): string {
  return raw
    .replace(/^```(?:mermaid)?\s*\r?\n?/i, '')
    .replace(/\r?\n?```\s*$/, '')
    .trim();
}

/**
 * 客户端交互式 Mermaid 架构图渲染器。
 * 使用动态 import 按需加载 mermaid 包，启用 strict 安全级别防止 SVG/HTML 注入，并支持源码切换与 SVG 下载。
 */
export function MermaidDiagram({ code, title = '系统架构图' }: MermaidDiagramProps) {
  const reactId = useId().replace(/[:]/g, '');
  const [svg, setSvg] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [mode, setMode] = useState<'diagram' | 'source'>('diagram');
  const [rendering, setRendering] = useState<boolean>(true);
  const [renderNonce, setRenderNonce] = useState<number>(0);

  const normalized = normalizeMermaidSource(code);

  useEffect(() => {
    let cancelled = false;
    async function renderGraph() {
      if (!normalized) {
        setSvg('');
        setError('');
        setRendering(false);
        return;
      }
      setRendering(true);
      setError('');
      const renderId = `repocare-mmd-${reactId}-${renderNonce}`;
      try {
        const mermaidModule = await import('mermaid');
        const mermaid = mermaidModule.default;
        const isDark = typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark';
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: isDark ? 'dark' : 'neutral',
          fontFamily: 'var(--font-sans, "PingFang SC", "Microsoft YaHei", sans-serif)',
          flowchart: {
            useMaxWidth: true,
            htmlLabels: false,
            curve: 'basis',
          },
        });
        const result = await mermaid.render(renderId, normalized);
        const sanitizedSvg = result.svg.replace(
          /\b(?:xlink:)?href\s*=\s*(["'])(?!https?:\/\/|#)[^"']*\1/gi,
          '',
        );
        if (!cancelled) {
          setSvg(sanitizedSvg);
          setError('');
        }
      } catch (err) {
        if (typeof document !== 'undefined') {
          document.getElementById(renderId)?.remove();
          document.getElementById(`d${renderId}`)?.remove();
        }
        if (!cancelled) {
          setSvg('');
          setError(err instanceof Error ? err.message : 'Mermaid 图表语法渲染失败，已回退源码预览。');
        }
      } finally {
        if (!cancelled) {
          setRendering(false);
        }
      }
    }
    void renderGraph();
    return () => {
      cancelled = true;
    };
  }, [normalized, reactId, renderNonce]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const observer = new MutationObserver(() => {
      setRenderNonce((n) => n + 1);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  function handleDownloadSvg() {
    if (!svg) return;
    const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${title.replace(/[^\w\u4e00-\u9fa5-]+/g, '_') || 'architecture'}.svg`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  return (
    <section className="studio-mermaid-box" aria-label={title}>
      <header className="studio-mermaid-head">
        <div>
          <strong>{title}</strong>
          <span className="studio-mermaid-badge">Mermaid Strict Render</span>
        </div>
        <div className="studio-mermaid-actions">
          <button
            type="button"
            className="studio-chip-btn"
            aria-pressed={mode === 'diagram'}
            onClick={() => setMode('diagram')}
          >
            <Eye size={14} /> 渲染图
          </button>
          <button
            type="button"
            className="studio-chip-btn"
            aria-pressed={mode === 'source'}
            onClick={() => setMode('source')}
          >
            <Code2 size={14} /> 源码
          </button>
          <button
            type="button"
            className="studio-chip-btn"
            onClick={() => setRenderNonce(n => n + 1)}
            title="重新渲染图表"
          >
            <RefreshCw size={14} />
          </button>
          {svg && (
            <button
              type="button"
              className="studio-chip-btn"
              onClick={handleDownloadSvg}
              title="下载 SVG 矢量架构图"
            >
              <Download size={14} /> 导出 SVG
            </button>
          )}
        </div>
      </header>

      {mode === 'source' || error ? (
        <div className="studio-mermaid-source">
          {error && <p className="studio-mermaid-error" role="status">{error}</p>}
          <pre><code>{normalized}</code></pre>
        </div>
      ) : (
        <div className="studio-mermaid-canvas">
          {rendering ? (
            <div className="studio-mermaid-loading" role="status">正在渲染交互式架构图...</div>
          ) : svg ? (
            // securityLevel='strict' 且 htmlLabels=false 已由 mermaid 安全引擎过滤脚本与危险标签
            <div className="studio-mermaid-svg" dangerouslySetInnerHTML={{ __html: svg }} />
          ) : (
            <p className="studio-mermaid-empty">暂无可渲染的 Mermaid 图表定义。</p>
          )}
        </div>
      )}
    </section>
  );
}
