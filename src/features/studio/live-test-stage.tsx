'use client';

import { useState, type JSX } from 'react';
import {
  CheckCircle2,
  Code2,
  FileCode2,
  ListChecks,
  RefreshCw,
  Save,
  Timer,
  Wrench,
  XCircle,
} from 'lucide-react';
import type {
  StudioArtifact,
  StudioSandboxTestCaseResult,
  StudioSandboxTestReport,
} from '@/contracts/studio';
import { CodeInspector } from './code-inspector';
import { SandboxTelemetryDeck } from './sandbox-telemetry-deck';
import "./live-test-stage.css";

export interface LiveTestStageProps {
  selectedPath: string;
  fileLanguage?: string;
  fileContent: string;
  running: boolean;
  artifact: StudioArtifact | null;
  sandboxReport: StudioSandboxTestReport | null;
  runningSandbox: boolean;
  applyingPatch: boolean;
  savingDraft: boolean;
  onGenerateTests: () => void;
  onRunSandbox: () => void;
  onApplyFixAllAndRerun: () => void;
  onOpenCodeDrawer?: () => void;
  onSaveDraft: () => void;
  onNotify?: (msg: string) => void;
}

const CATEGORY_LABELS: Record<StudioSandboxTestCaseResult['category'], string> = {
  contract: '源码契约',
  boundary: '参数校验',
  'dos-guard': '分页边界',
  security: '安全规则',
};

export function LiveTestStage({
  selectedPath,
  fileLanguage,
  fileContent,
  running,
  artifact,
  sandboxReport,
  runningSandbox,
  applyingPatch,
  savingDraft,
  onGenerateTests,
  onRunSandbox,
  onApplyFixAllAndRerun,
  onOpenCodeDrawer,
  onSaveDraft,
  onNotify,
}: LiveTestStageProps): JSX.Element {
  const [focusedSymbolKey, setFocusedSymbolKey] = useState<string | null>(null);
  const targets = artifact?.testTargets ?? [];
  const focusedTarget = targets.find((target) => `${target.symbol}:${target.line}` === focusedSymbolKey);

  return (
    <div className="lts-root">
      <SandboxTelemetryDeck
        selectedPath={selectedPath}
        fileContent={fileContent}
        artifact={artifact}
        sandboxReport={sandboxReport}
        runningSandbox={runningSandbox}
        onRunSandbox={onRunSandbox}
        onOpenCodeDrawer={onOpenCodeDrawer}
      />

      {(sandboxReport || runningSandbox) && (
        <section className="lts-panel lts-report" aria-label="源码规则断言结果" aria-busy={runningSandbox}>
          <div className="lts-toolbar">
            <div className="lts-inline">
              <ListChecks size={15} aria-hidden="true" />
              <strong>源码规则检查</strong>
              {sandboxReport && (
                <>
                  <span className="lts-count">通过 {sandboxReport.passed}/{sandboxReport.total} 项断言</span>
                  <span className="lts-meta lts-duration">
                    <Timer size={13} aria-hidden="true" />
                    总耗时 {sandboxReport.totalDurationMs} ms
                  </span>
                </>
              )}
            </div>

            {sandboxReport && (
              <div className="lts-actions">
                {sandboxReport.failed > 0 && (
                  <button
                    type="button"
                    className="lts-btn lts-btn-primary"
                    disabled={applyingPatch || runningSandbox}
                    onClick={onApplyFixAllAndRerun}
                  >
                    <Wrench size={13} aria-hidden="true" />
                    {applyingPatch ? '正在修复并复查…' : '修复快照并复查规则'}
                  </button>
                )}
                <button
                  type="button"
                  className="lts-btn"
                  disabled={runningSandbox || applyingPatch}
                  onClick={onRunSandbox}
                >
                  <RefreshCw size={13} className={runningSandbox ? 'lts-spin' : undefined} aria-hidden="true" />
                  {runningSandbox ? '正在检查…' : '重新检查规则'}
                </button>
              </div>
            )}
          </div>

          <p className="lts-report-note">
            {sandboxReport && <><code className="lts-path">{sandboxReport.targetFile}</code> · </>}
            {runningSandbox
              ? sandboxReport ? '正在重新检查，当前显示上次结果。' : '正在检查当前源码快照…'
              : '已检查源码快照中的静态规则。仓库测试套件需单独运行。'}
          </p>

          {sandboxReport?.cases.map((testCase) => {
            const passed = testCase.status === 'passed';
            const StatusIcon = passed ? CheckCircle2 : XCircle;

            return (
              <article className="lts-case" key={testCase.id}>
                <div>
                  <strong>{testCase.title}</strong>
                  <div className="lts-inline lts-meta">
                    <span className={`lts-status ${passed ? 'is-pass' : 'is-fail'}`}>
                      <StatusIcon size={13} aria-hidden="true" />
                      {passed ? '通过' : '未通过'}
                    </span>
                    <span>{CATEGORY_LABELS[testCase.category] ?? testCase.category}</span>
                    <span className="lts-duration" title="规则检查耗时">{testCase.durationMs} ms</span>
                  </div>
                </div>
                <dl className="lts-case-fields">
                  <div>
                    <dt>检查输入</dt>
                    <dd><code>{testCase.inputSummary}</code></dd>
                  </div>
                  <div>
                    <dt>预期</dt>
                    <dd>{testCase.expectedSummary}</dd>
                  </div>
                  <div>
                    <dt>规则结果</dt>
                    <dd>{testCase.actualSummary}</dd>
                  </div>
                  {!passed && testCase.fixHint && (
                    <div>
                      <dt>修复建议</dt>
                      <dd>{testCase.fixHint}</dd>
                    </div>
                  )}
                </dl>
              </article>
            );
          })}
        </section>
      )}

      {targets.length > 0 && (
        <section className="lts-panel" aria-label="已提取被测函数符号">
          <div className="lts-toolbar lts-targets">
            <span className="lts-inline">
              <Code2 size={15} aria-hidden="true" />
              <strong>被测符号 ({targets.length})</strong>
            </span>
            {targets.map((target) => {
              const key = `${target.symbol}:${target.line}`;
              return (
                <button
                  key={key}
                  type="button"
                  className="lts-target"
                  aria-pressed={focusedSymbolKey === key}
                  title={`${target.kind === 'handler' ? 'HTTP 路由' : '导出符号'} · 查看建议断言`}
                  onClick={() => setFocusedSymbolKey((previous) => previous === key ? null : key)}
                >
                  <span>{target.symbol}{target.kind === 'function' ? '()' : ''}</span>
                  <span className="lts-target-line">L{target.line}</span>
                </button>
              );
            })}
          </div>
          {focusedTarget && focusedTarget.assertions.length > 0 && (
            <ul className="lts-assertions" aria-label="建议断言">
              {focusedTarget.assertions.map((assertion) => <li key={assertion}>{assertion}</li>)}
            </ul>
          )}
        </section>
      )}

      <div className="lts-code-section">
        <div className="lts-toolbar">
          <span className="lts-inline">
            <Code2 size={15} aria-hidden="true" />
            <strong>{artifact ? '单元测试草稿' : '当前待测源码'}</strong>
          </span>
          <div className="lts-actions">
            <button
              type="button"
              className={artifact ? 'lts-btn' : 'lts-btn lts-btn-primary'}
              disabled={running}
              onClick={onGenerateTests}
              title="生成测试草稿并检查规则"
            >
              {artifact ? <RefreshCw size={13} aria-hidden="true" /> : <FileCode2 size={13} aria-hidden="true" />}
              {running ? '正在生成测试草稿…' : artifact ? '重新生成草稿' : '生成测试草稿'}
            </button>
            {artifact && (
              <button
                type="button"
                className="lts-btn lts-btn-primary"
                disabled={savingDraft}
                onClick={onSaveDraft}
              >
                <Save size={13} aria-hidden="true" />
                {savingDraft ? '保存中…' : '保存到草稿与交付'}
              </button>
            )}
          </div>
        </div>
        <CodeInspector
          className="lts-inspector"
          path={artifact ? artifact.targetPath : selectedPath || 'src/pending-target.ts'}
          language={artifact ? artifact.language : fileLanguage}
          content={artifact ? artifact.content : fileContent || '// 从文件列表选择待测源码，或生成单元测试草稿'}
          onCopy={() =>
            onNotify?.(artifact ? `已复制单元测试代码：${artifact.targetPath}` : `已复制源码：${selectedPath}`)
          }
        />
      </div>
    </div>
  );
}
