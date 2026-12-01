'use client';

import { useMemo, useState } from 'react';
import { FileCode2 } from 'lucide-react';
import type {
  SecurityGuardReport,
  StudioFileRiskSummary,
} from '@/contracts/studio';
import "./security-telemetry-deck.css";

export interface SecurityTelemetryDeckProps {
  files: Array<{ path: string; language: string; size: number }>;
  fileRisks?: StudioFileRiskSummary[];
  securityReport: SecurityGuardReport | null;
  patchedFiles: string[];
  ignoredIds?: ReadonlySet<string>;
  selectedPath: string;
  onSelectFile: (path: string, line?: number) => void;
}

function normalizePath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function isSameOrSuffix(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  const na = normalizePath(a);
  const nb = normalizePath(b);
  return Boolean(na && nb && (na === nb || na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`)));
}

const STATUS_ORDER: Record<'high' | 'medium' | 'low' | 'patched' | 'clean', number> = {
  high: 0,
  medium: 1,
  low: 2,
  patched: 3,
  clean: 4,
};

const STATUS_LABEL = {
  high: '高风险',
  medium: '中风险',
  low: '低风险',
  patched: '已处理补丁',
  clean: '暂无待复核项',
};

export function SecurityTelemetryDeck({
  files,
  fileRisks = [],
  securityReport,
  patchedFiles,
  ignoredIds,
  selectedPath,
  onSelectFile,
}: SecurityTelemetryDeckProps) {
  const [filterMode, setFilterMode] = useState<'all' | 'issues'>('all');

  const items = useMemo(() => {
    const coreFiles = files.filter((f) => !/\.(lock)$/i.test(f.path));
    const sourceFiles = coreFiles.length > 0 ? coreFiles : files;
    const allCleanByReport = Boolean(securityReport && securityReport.findings.length === 0);

    return sourceFiles
      .map((file) => {
        const cleanPath = normalizePath(file.path);
        const parts = cleanPath.split('/').filter(Boolean);
        const displayPath = parts.length <= 2 ? cleanPath : parts.slice(-2).join('/');

        const isPatched = patchedFiles.some((p) => isSameOrSuffix(p, file.path));
        const activeFindings = securityReport
          ? securityReport.findings.filter(
              (f) => isSameOrSuffix(f.filePath, file.path) && !ignoredIds?.has(f.id),
            )
          : [];
        const staticRisk = fileRisks.find((r) => isSameOrSuffix(r.path, file.path));
        const preRiskId = `prerisk-${file.path}`;

        let status: 'high' | 'medium' | 'low' | 'patched' | 'clean';
        let issueCount = 0;
        let firstLine: number | undefined;

        if (isPatched || allCleanByReport) {
          status = isPatched ? 'patched' : 'clean';
        } else if (securityReport) {
          if (activeFindings.length > 0) {
            issueCount = activeFindings.length;
            const hasHigh = activeFindings.some((f) => f.severity === 'high');
            const hasMed = activeFindings.some((f) => f.severity === 'medium');
            status = hasHigh ? 'high' : hasMed ? 'medium' : 'low';
            firstLine = activeFindings[0].line;
          } else {
            status = 'clean';
          }
        } else if (
          staticRisk &&
          staticRisk.highestSeverity !== 'clean' &&
          staticRisk.issueCount > 0 &&
          !ignoredIds?.has(preRiskId)
        ) {
          status = staticRisk.highestSeverity;
          issueCount = staticRisk.issueCount;
          firstLine = staticRisk.line;
        } else {
          status = 'clean';
        }

        return {
          path: file.path,
          displayPath,
          status,
          issueCount,
          firstLine,
        };
      })
      .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);
  }, [fileRisks, files, ignoredIds, patchedFiles, securityReport]);

  const issueFilesCount = useMemo(
    () => items.filter((i) => i.issueCount > 0).length,
    [items],
  );

  const visibleItems = useMemo(
    () => (filterMode === 'issues' ? items.filter((i) => i.issueCount > 0) : items),
    [filterMode, items],
  );

  return (
    <aside className="rft-root" aria-label="待审查文件与问题列表">
      <div className="rft-filter-bar" role="tablist" aria-label="文件筛选">
        <button
          type="button"
          role="tab"
          aria-selected={filterMode === 'all'}
          className={`rft-tab ${filterMode === 'all' ? 'is-active' : ''}`}
          onClick={() => setFilterMode('all')}
        >
          全部 ({items.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={filterMode === 'issues'}
          className={`rft-tab ${filterMode === 'issues' ? 'is-active' : ''}`}
          onClick={() => setFilterMode('issues')}
        >
          待复核 ({issueFilesCount})
        </button>
      </div>

      {visibleItems.length > 0 ? (
        <ul className="rft-list" role="list">
          {visibleItems.map((item) => {
            const isSelected = isSameOrSuffix(selectedPath, item.path);
            const statusLabel = item.issueCount > 0
              ? `静态扫描有 ${item.issueCount} 项待复核，最高为${STATUS_LABEL[item.status]}`
              : STATUS_LABEL[item.status];
            return (
              <li key={item.path} title={item.path}>
                <button
                  type="button"
                  className={`rft-row ${isSelected ? 'is-active' : ''}`}
                  aria-label={`${item.path}，${statusLabel}`}
                  aria-current={isSelected ? 'true' : undefined}
                  onClick={() => onSelectFile(item.path, item.firstLine)}
                >
                  <span className="rft-file">
                    <FileCode2 size={14} aria-hidden="true" />
                    <span className="rft-path">{item.displayPath}</span>
                  </span>
                  {item.issueCount > 0 ? (
                    <span className={`rft-count sev-${item.status}`} title={statusLabel}>
                      {item.issueCount}
                    </span>
                  ) : (
                    <span className="rft-clean-mark" title={statusLabel}>
                      {item.status === 'patched' ? '已处理' : '—'}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="rft-empty">
          {items.length === 0 ? '暂无可审查的文件。' : '静态扫描暂无待复核项。'}
        </div>
      )}
    </aside>
  );
}
