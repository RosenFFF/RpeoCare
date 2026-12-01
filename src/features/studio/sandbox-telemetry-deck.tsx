'use client';

import { useMemo } from 'react';
import { FileCode2, FlaskConical, Play } from 'lucide-react';
import type {
  StudioArtifact,
  StudioSandboxTestReport,
} from '@/contracts/studio';
import "./sandbox-telemetry-deck.css";

export interface SandboxTelemetryDeckProps {
  selectedPath: string;
  fileContent: string;
  artifact: StudioArtifact | null;
  sandboxReport: StudioSandboxTestReport | null;
  runningSandbox: boolean;
  generatingTests?: boolean;
  onRunSandbox: () => void;
  onGenerateTests?: () => void;
  onOpenCodeDrawer?: () => void;
}

interface ParsedSymbolTarget {
  name: string;
  kind: 'HTTP' | 'FN' | 'CLS';
  line: number;
}

function extractRealtimeSymbols(content: string): ParsedSymbolTarget[] {
  if (!content) return [];
  const lines = content.split(/\r?\n/).slice(0, 600);
  const found: ParsedSymbolTarget[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.startsWith('//') || line.startsWith('#')) continue;

    const tsFn =
      line.match(/^export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/) ||
      line.match(/^export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/);
    if (tsFn && !seen.has(tsFn[1])) {
      seen.add(tsFn[1]);
      const isHttp = /^(GET|POST|PUT|PATCH|DELETE)$/.test(tsFn[1]);
      found.push({ name: tsFn[1], kind: isHttp ? 'HTTP' : 'FN', line: i + 1 });
      continue;
    }

    const pyFn = line.match(/^(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/);
    if (pyFn && !pyFn[1].startsWith('__') && !seen.has(pyFn[1])) {
      seen.add(pyFn[1]);
      found.push({ name: pyFn[1], kind: 'FN', line: i + 1 });
      continue;
    }

    const cls = line.match(/^(?:export\s+)?class\s+([A-Za-z_][\w]*)/);
    if (cls && !seen.has(cls[1])) {
      seen.add(cls[1]);
      found.push({ name: cls[1], kind: 'CLS', line: i + 1 });
    }
  }

  return found.slice(0, 8);
}

/**
 * 单元测试概览与可测导出函数面板。
 */
export function SandboxTelemetryDeck({
  selectedPath,
  fileContent,
  artifact,
  sandboxReport,
  runningSandbox,
  generatingTests,
  onRunSandbox,
  onGenerateTests,
  onOpenCodeDrawer,
}: SandboxTelemetryDeckProps) {
  const symbols = useMemo(() => {
    if (artifact?.testTargets && artifact.testTargets.length > 0) {
      return artifact.testTargets.slice(0, 8).map((t) => ({
        name: t.symbol,
        kind: (t.kind === 'handler' ? 'HTTP' : t.kind === 'class' ? 'CLS' : 'FN') as
          | 'HTTP'
          | 'FN'
          | 'CLS',
        line: t.line,
      }));
    }
    return extractRealtimeSymbols(fileContent);
  }, [artifact?.testTargets, fileContent]);

  return (
    <section
      className="sbtd-root"
      aria-label="当前文件的测试草稿与规则概览"
    >
      <dl className="sbtd-metrics-grid">
        <div className="sbtd-metric-item">
          <dt className="sbtd-metric-label">断言通过情况</dt>
          <dd className="sbtd-metric-value">
            {sandboxReport ? `${sandboxReport.passed} / ${sandboxReport.total}` : '待运行'}
            {sandboxReport ? (
              <small>{sandboxReport.failed === 0 ? '全部通过' : `${sandboxReport.failed} 项未通过`}</small>
            ) : null}
          </dd>
        </div>

        <div className="sbtd-metric-item">
          <dt className="sbtd-metric-label">测试草稿框架</dt>
          <dd className="sbtd-metric-value">
            {sandboxReport?.framework || '待检查'}
          </dd>
        </div>

        <div className="sbtd-metric-item">
          <dt className="sbtd-metric-label">已提取可测函数</dt>
          <dd className="sbtd-metric-value">
            {symbols.length}
            <small>个导出函数 / 路由</small>
          </dd>
        </div>

      </dl>

      <div className="sbtd-bottom-row">
        <div className="sbtd-symbols-wrap">
          <span className="sbtd-symbols-title">导出函数：</span>
          {symbols.length > 0 ? (
            symbols.map((sym) => (
              <span key={`${sym.name}-${sym.line}`} className="sbtd-symbol">
                <span>{sym.kind === 'FN' ? `${sym.name}()` : sym.name}</span>
                <em>L{sym.line}</em>
              </span>
            ))
          ) : (
            <span className="sbtd-symbols-title">
              {selectedPath || '当前文件暂无导出函数'}
            </span>
          )}
        </div>

        <div className="sbtd-actions">
          {onOpenCodeDrawer && (
            <button
              type="button"
              className="button button-secondary"
              onClick={onOpenCodeDrawer}
            >
              <FileCode2 size={15} />
              <span>查看被测源码</span>
            </button>
          )}
          {onGenerateTests && (
            <button
              type="button"
              className="button button-secondary"
              disabled={generatingTests}
              onClick={onGenerateTests}
            >
              <FlaskConical size={14} aria-hidden="true" />
              <span>{generatingTests ? '正在生成单测…' : '生成单元测试代码'}</span>
            </button>
          )}
          <button
            type="button"
            className="button button-primary"
            disabled={runningSandbox}
            onClick={onRunSandbox}
          >
            <Play size={14} />
            <span>{runningSandbox ? '正在检查…' : '检查源码规则'}</span>
          </button>
        </div>
      </div>
    </section>
  );
}
