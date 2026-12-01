'use client';

import { useEffect, useRef, useState } from 'react';
import { Check, Cpu, ShieldCheck, Wrench, X } from 'lucide-react';
import type { SecurityGuardFinding } from '@/contracts/studio';
import type { LocalQuickFixResult } from '@/contracts/zones';

const AI_API = '/api/workbench/local/ai';
const LOCAL_API = '/api/workbench/local';
const engineLabels: Record<LocalQuickFixResult['engineMode'], string> = {
  'ai-model': '模型生成候选修复',
  'regex-rule': '安全确定性正则规则',
  none: '仅人工修复建议（无自动改写）',
};

async function api<T>(url: string, body: unknown, method: 'POST', { signal }: { signal: AbortSignal }): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  const value = await response.json().catch(() => {
    throw new Error('服务未返回有效响应，请刷新并检查登录状态。');
  });
  if (!response.ok) throw new Error(value.error || '请求失败，请重试。');
  return value;
}

export function InlineQuickFixAction({
  filePath,
  finding,
  onApplied,
  onNotify,
}: {
  filePath: string;
  finding: SecurityGuardFinding;
  onApplied: () => void;
  onNotify: (message: string, tone?: 'success' | 'error') => void;
}) {
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [preview, setPreview] = useState<LocalQuickFixResult | null>(null);
  const [error, setError] = useState('');
  const triggerBtnRef = useRef<HTMLButtonElement>(null);
  const requestRef = useRef<AbortController | null>(null);
  const canApply = preview && preview.applicable && !preview.advisoryOnly
    && (preview.engineMode === 'ai-model' || preview.engineMode === 'regex-rule')
    && preview.proposedContent !== preview.beforeContent;

  useEffect(() => () => requestRef.current?.abort(), []);

  function closePreview() {
    setPreview(null);
    setError('');
    requestAnimationFrame(() => triggerBtnRef.current?.focus());
  }

  async function handleGeneratePreview() {
    if (requestRef.current) return;
    const controller = new AbortController();
    requestRef.current = controller;
    const { signal } = controller;
    setLoading(true);
    setError('');
    try {
      const { quickFix } = await api<{ quickFix: LocalQuickFixResult }>(AI_API, {
        action: 'quick-fix',
        path: filePath,
        findingId: finding.id,
        rule: finding.rule,
        line: finding.line,
        message: finding.message,
        suggestion: finding.suggestion,
      }, 'POST', { signal });
      if (!signal.aborted) setPreview(quickFix);
    } catch (cause) {
      if (signal.aborted) return;
      const msg = cause instanceof Error ? cause.message : '未能生成原地修复预览。';
      setError(msg);
    } finally {
      requestRef.current = null;
      if (!signal.aborted) setLoading(false);
    }
  }

  async function handleApplyToWorktree() {
    if (!preview || !canApply || requestRef.current) return;
    const controller = new AbortController();
    requestRef.current = controller;
    const { signal } = controller;
    setApplying(true);
    setError('');
    try {
      await api(LOCAL_API, {
        action: 'write-file',
        path: preview.path,
        content: preview.proposedContent,
        source: 'local-quick-fix',
        allowOverwrite: true,
        expectedBeforeSha256: preview.expectedBeforeSha256,
      }, 'POST', { signal });
      if (signal.aborted) return;
      onNotify(
        `已通过乐观锁校验安全写回 ${preview.path}（静态安检评分 ${preview.beforeScore} → ${preview.afterScore}）。`,
        'success',
      );
      closePreview();
      onApplied();
    } catch (cause) {
      if (signal.aborted) return;
      const msg = cause instanceof Error ? cause.message : '写回工作树失败，可能外部文件已被并发修改。';
      setError(msg);
      onNotify(msg, 'error');
    } finally {
      requestRef.current = null;
      if (!signal.aborted) setApplying(false);
    }
  }

  return (
    <div className="lcw-quickfix-wrap">
      {!preview ? (
        <div className="lcw-quickfix-bar">
          <button
            ref={triggerBtnRef}
            type="button"
            className="lcw-btn lcw-small"
            disabled={loading}
            onClick={() => void handleGeneratePreview()}
          >
            <Wrench size={12} aria-hidden="true" />
            {loading ? '正在生成修复预览或建议…' : '生成修复预览 / 建议'}
          </button>
          {error && <span className="lcw-quickfix-err" role="alert">{error}</span>}
        </div>
      ) : (
        <div className="lcw-quickfix-card" role="region" aria-label={`针对 ${finding.rule} 的原地修复预览`}>
          <header className="lcw-quickfix-head">
            <div>
              <span
                className="lcw-badge"
                data-tone={preview.afterScore > preview.beforeScore ? 'success'
                  : preview.afterScore < preview.beforeScore ? 'error' : 'neutral'}
              >
                <ShieldCheck size={12} aria-hidden="true" />
                安全评分 {preview.beforeScore} → {preview.afterScore} / 100
              </span>
              <span className="lcw-badge">
                <Cpu size={11} aria-hidden="true" />
                {engineLabels[preview.engineMode] ?? engineLabels.none}
              </span>
            </div>
            <button
              type="button"
              className="lcw-btn lcw-small lcw-plain"
              disabled={applying}
              onClick={closePreview}
              aria-label="关闭修复预览"
            >
              <X size={13} aria-hidden="true" />关闭预览
            </button>
          </header>
          <p className="lcw-quickfix-desc">{preview.explanation}</p>
          {preview.warning && <p className="lcw-notice" data-tone="warning" role="status">{preview.warning}</p>}
          {!canApply && <p className="lcw-quickfix-desc">人工修复建议：{finding.suggestion}</p>}
          {canApply && preview.diff && <pre className="lcw-quickfix-diff"><code>{preview.diff}</code></pre>}
          {error && <p className="lcw-notice" data-tone="error" role="alert">{error}</p>}
          {canApply && (
            <div className="lcw-quickfix-foot">
              <small>写入前将校验 SHA-256 乐观锁（{preview.expectedBeforeSha256.slice(0, 10)}…），绝不静默覆盖外部修改。</small>
              <button
                type="button"
                className="lcw-btn lcw-small lcw-primary"
                disabled={applying}
                onClick={() => void handleApplyToWorktree()}
              >
                <Check size={13} aria-hidden="true" />
                {applying ? '正在受控写回磁盘…' : '确认受控写回本机工作树'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
