'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  AlertTriangle,
  Check,
  Code2,
  Cpu,
  FileCode2,
  FlaskConical,
  MessageSquareCode,
  Play,
  ShieldAlert,
  UserCheck,
  X,
} from 'lucide-react';
import type {
  LocalPreReviewCategory,
  LocalPreReviewFinding,
  LocalPreReviewReport,
  LocalTestDraftResult,
} from '@/contracts/zones';
import { api } from '@/features/workbench/client';
import { UnifiedDiff } from './lib/diff';
import { openFileInIde, stageChatHandoff } from './lib/ide-link';

const AI_API = '/api/workbench/local/ai';
const LOCAL_API = '/api/workbench/local';

const categoryLabels: Record<LocalPreReviewCategory, string> = {
  'scope-creep': '范围偏离 (Scope Creep)',
  'breaking-export': '公开导出变更',
  'missing-test': '缺失同步测试',
  convention: '社区准入规范',
  risk: '架构与边界风险',
};

const severityMeta: Record<LocalPreReviewFinding['severity'], { label: string; tone: 'error' | 'warning' | 'neutral' }> = {
  blocker: { label: '维护者阻断', tone: 'error' },
  warning: { label: '维护者关注', tone: 'warning' },
  suggestion: { label: '优化建议', tone: 'neutral' },
};

export interface MaintainerReviewPanelProps {
  rootPath: string;
  clean: boolean;
  selectedPaths: string[];
  canMutateLocal: boolean;
  onFocusFile: (path: string) => void;
  onRefreshAfterWrite: () => void;
  onInjectTestCommand: (command: string) => void;
  onNotify: (message: string, tone?: 'success' | 'error') => void;
}

/**
 * 模拟上游开源维护者本地 Pre-Review + 缺失测试最小草案受控写盘闭环面板。
 */
export function MaintainerReviewPanel({
  rootPath,
  clean,
  selectedPaths,
  canMutateLocal,
  onFocusFile,
  onRefreshAfterWrite,
  onInjectTestCommand,
  onNotify,
}: MaintainerReviewPanelProps) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [report, setReport] = useState<LocalPreReviewReport | null>(null);
  const [error, setError] = useState('');

  const [draftingFor, setDraftingFor] = useState<string | null>(null);
  const [testDraft, setTestDraft] = useState<LocalTestDraftResult | null>(null);
  const [writingDraft, setWritingDraft] = useState(false);

  async function runPreReview() {
    if (loading || clean) return;
    setLoading(true);
    setError('');
    try {
      const { report: nextReport } = await api<{ report: LocalPreReviewReport }>(AI_API, {
        action: 'pre-review',
        ...(selectedPaths.length > 0 ? { paths: selectedPaths } : {}),
      });
      setReport(nextReport);
      onNotify(nextReport.summary, nextReport.blockerCount > 0 ? 'error' : 'success');
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : '执行维护者预审失败。';
      setError(msg);
      onNotify(msg, 'error');
    } finally {
      setLoading(false);
    }
  }

  async function handleDraftTest(sourcePath: string) {
    if (draftingFor) return;
    setDraftingFor(sourcePath);
    try {
      const { testDraft: result } = await api<{ testDraft: LocalTestDraftResult }>(AI_API, {
        action: 'draft-test',
        sourcePath,
      });
      setTestDraft(result);
      onNotify(`已为 ${sourcePath} 生成最小测试草案（${result.targetTestPath}）。`, 'success');
    } catch (cause) {
      onNotify(cause instanceof Error ? cause.message : '生成测试草案失败。', 'error');
    } finally {
      setDraftingFor(null);
    }
  }

  async function handleApplyTestDraft(andRunVerify: boolean) {
    if (!testDraft || writingDraft || !canMutateLocal) return;
    setWritingDraft(true);
    try {
      await api(LOCAL_API, {
        action: 'write-file',
        path: testDraft.targetTestPath,
        content: testDraft.proposedContent,
        source: 'local-test-draft',
        allowOverwrite: testDraft.exists,
        ...(testDraft.expectedBeforeSha256 ? { expectedBeforeSha256: testDraft.expectedBeforeSha256 } : {}),
      });
      onRefreshAfterWrite();
      if (andRunVerify) {
        onInjectTestCommand(testDraft.recommendedCommand);
      }
      onNotify(
        andRunVerify
          ? `已受控写入 ${testDraft.targetTestPath} 并将命令「${testDraft.recommendedCommand}」填入双版验证舱。`
          : `已受控写入测试草案 ${testDraft.targetTestPath}（未自动暂存或提交）。`,
        'success',
      );
      setTestDraft(null);
    } catch (cause) {
      onNotify(cause instanceof Error ? cause.message : '写入测试草案失败。', 'error');
    } finally {
      setWritingDraft(false);
    }
  }

  function handleSendToChat() {
    if (!report) return;
    const findingBullets = report.findings
      .slice(0, 6)
      .map(f => `- [${severityMeta[f.severity].label}][${categoryLabels[f.category]}] ${f.path}${f.line ? `:${f.line}` : ''}：${f.title}（${f.detail}）`)
      .join('\n');
    stageChatHandoff({
      posture: 'code-review',
      attachedFile: report.findings[0]?.path,
      prompt: [
        `请协助我逐条修复本地工作树「模拟上游维护者预审」检出的以下问题：`,
        findingBullets || report.summary,
        '请按优先级给出最小、无回归的代码或测试改进方案。',
      ].join('\n\n'),
    });
    router.push('/chat?handoff=1&zone=local');
  }

  function openInIde(filePath: string, line?: number) {
    const res = openFileInIde(rootPath, filePath, line);
    if (!res.ok) {
      onNotify('无法构造本机编辑器路径，请手动在编辑器打开。', 'error');
    } else {
      onNotify(`已请求本机编辑器打开 ${filePath}${line ? `:${line}` : ''}。`, 'success');
    }
  }

  return (
    <section className="lcw-card lcw-prereview" aria-label="模拟上游维护者本地预审与补测试闭环">
      <header className="lcw-section-head">
        <div>
          <h2><UserCheck size={16} aria-hidden="true" />模拟上游维护者本地 Pre-Review</h2>
          <span className="lcw-badge">Scope Creep · 破坏性导出 · 缺测拦截 · 社区准入</span>
        </div>
        <div className="lcw-prereview-actions">
          {report && report.findings.length > 0 && (
            <button type="button" className="lcw-btn lcw-small" onClick={handleSendToChat}>
              <MessageSquareCode size={13} aria-hidden="true" />带预审问题进智能体台
            </button>
          )}
          <button
            type="button"
            className="lcw-btn lcw-small lcw-primary"
            disabled={loading || clean}
            onClick={() => void runPreReview()}
          >
            <UserCheck size={13} aria-hidden="true" />
            {loading ? '正在模拟维护者审阅…' : report ? '重新执行预审' : '运行维护者预审'}
          </button>
        </div>
      </header>

      {!report && !error && (
        <p className="lcw-prereview-hint">
          在真正提 PR 给上游开源维护者前，先用静态导出签名比对、Issue 范围偏离检测、同步测试核查及 AI 视角提前演练审阅。
        </p>
      )}

      {error && <p className="lcw-notice" data-tone="error" role="alert">{error}</p>}

      {report && (
        <div className="lcw-prereview-body">
          <div className="lcw-prereview-summary">
            <span className="lcw-badge" data-tone={report.blockerCount > 0 ? 'error' : report.warningCount > 0 ? 'warning' : 'success'}>
              {report.blockerCount > 0 ? <ShieldAlert size={12} aria-hidden="true" /> : report.warningCount > 0 ? <AlertTriangle size={12} aria-hidden="true" /> : <Check size={12} aria-hidden="true" />}
              {report.summary}
            </span>
            <span className="lcw-badge">
              <Cpu size={11} aria-hidden="true" />
              {report.engineMode === 'ai-model' ? `静态规则 + ${report.modelLabel || 'AI 模型'}` : '确定性静态预审引擎'}
            </span>
          </div>

          {report.findings.length > 0 && (
            <ul className="lcw-prereview-list">
              {report.findings.map(item => {
                const sev = severityMeta[item.severity];
                return (
                  <li key={item.id} className="lcw-prereview-item" data-severity={item.severity}>
                    <div className="lcw-prereview-item-top">
                      <span className="lcw-badge" data-tone={sev.tone}>{sev.label}</span>
                      <span className="lcw-stage-tag">{categoryLabels[item.category]}</span>
                      <button
                        type="button"
                        className="lcw-path-chip"
                        onClick={() => onFocusFile(item.path)}
                        title="在检视器中聚焦该文件"
                      >
                        <FileCode2 size={12} aria-hidden="true" />
                        <code>{item.path}{item.line ? `:${item.line}` : ''}</code>
                      </button>
                      {canMutateLocal && (
                        <button
                          type="button"
                          className="lcw-link-btn"
                          onClick={() => openInIde(item.path, item.line)}
                          title="在 VS Code / Cursor 中直达该文件行号"
                        >
                          <Code2 size={12} aria-hidden="true" />编辑器直达
                        </button>
                      )}
                      {item.category === 'missing-test' && canMutateLocal && (
                        <button
                          type="button"
                          className="lcw-btn lcw-small"
                          disabled={draftingFor !== null}
                          onClick={() => void handleDraftTest(item.path)}
                        >
                          <FlaskConical size={12} aria-hidden="true" />
                          {draftingFor === item.path ? '正在起草单测…' : '起草最小单测'}
                        </button>
                      )}
                    </div>
                    <strong>{item.title}</strong>
                    <p>{item.detail}</p>
                    <small className="lcw-gate-tip">维护者建议：{item.suggestion}</small>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {testDraft && (
        <div className="lcw-test-draft-box" role="region" aria-label="最小测试草案预览">
          <div className="lcw-test-draft-head">
            <div>
              <strong><FlaskConical size={14} aria-hidden="true" />测试草案预览：<code>{testDraft.targetTestPath}</code></strong>
              <span className="lcw-badge">{testDraft.exists ? '追加至既有测试文件' : '新建测试文件'}</span>
              <span className="lcw-badge">推荐命令：<code>{testDraft.recommendedCommand}</code></span>
            </div>
            <button type="button" className="lcw-icon-op" aria-label="关闭测试草案预览" onClick={() => setTestDraft(null)}>
              <X size={14} aria-hidden="true" />
            </button>
          </div>
          <p className="lcw-test-draft-note">{testDraft.explanation}</p>
          {testDraft.warning && <p className="lcw-notice" data-tone="warning">{testDraft.warning}</p>}
          <UnifiedDiff diff={testDraft.diff} truncated={false} />
          <div className="lcw-deliver-foot">
            <p>写盘将记入 AI 贡献可信溯源单（<code>local-test-draft</code>），且不会自动执行 git add / commit。</p>
            <button
              type="button"
              className="lcw-btn lcw-small"
              disabled={writingDraft || !testDraft.applicable}
              onClick={() => void handleApplyTestDraft(false)}
            >
              仅受控写入工作树
            </button>
            <button
              type="button"
              className="lcw-btn lcw-small lcw-primary"
              disabled={writingDraft || !testDraft.applicable}
              onClick={() => void handleApplyTestDraft(true)}
            >
              <Play size={13} aria-hidden="true" />
              {writingDraft ? '正在写盘…' : '写入并填入双版对照验证'}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
