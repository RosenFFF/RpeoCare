'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Box,
  ChevronDown,
  ChevronUp,
  Code2,
  Cpu,
  FlaskConical,
  History,
  MessageSquareCode,
  Play,
  ShieldAlert,
  Square,
  Stethoscope,
  Workflow,
} from 'lucide-react';
import type {
  LocalCommandExecutionStep,
  LocalPairedVerificationInput,
  LocalPairedVerificationRecord,
  LocalRegressionDiagnosis,
  LocalVerificationDiscovery,
  LocalVerificationIsolationMode,
  LocalWorkingTreeSnapshot,
} from '@/contracts/zones';
import { api } from '@/features/workbench/client';
import { errorText } from './lib/diff';
import { openFileInIde, stageChatHandoff } from './lib/ide-link';

const LOCAL_VERIFY = '/api/workbench/local/verify';
const LOCAL_AI = '/api/workbench/local/ai';

export interface LocalVerificationEvidence {
  latestRecord: LocalPairedVerificationRecord | null;
  verifyFingerprintMatched: boolean;
  blockingRegressedVerify: LocalPairedVerificationRecord | null;
}

export interface LocalPairedVerificationDeckProps {
  tree: LocalWorkingTreeSnapshot;
  workspaceRevision: number;
  selectedPaths: string[];
  injectedTestCommands?: string[] | null;
  injectedFailureSignal?: string | null;
  onFocusFile?: (path: string) => void;
  onEvidenceChange: (evidence: LocalVerificationEvidence) => void;
  onNotify?: (text: string, tone?: 'success' | 'error') => void;
}

interface DiscoveryResponse {
  discovery: LocalVerificationDiscovery | null;
  latestRecord: LocalPairedVerificationRecord | null;
  recentRecords?: LocalPairedVerificationRecord[];
}

async function verificationRequest<T>(options: RequestInit): Promise<T> {
  const response = await fetch(LOCAL_VERIFY, options);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || `验证服务请求失败（HTTP ${response.status}）。`);
  }
  return response.json();
}

function matchesWorktree(rec: LocalPairedVerificationRecord, headSha: string, discovery: LocalVerificationDiscovery | null) {
  // 服务端已明确核验覆盖路径与实时差异指纹时，直接以服务端权威判定为准，不回退到宽松判断。
  if (typeof rec.matchesCurrentWorktree === 'boolean') return rec.matchesCurrentWorktree;
  return Boolean(
    rec.headSha === headSha &&
    discovery?.currentDiffFingerprint &&
    rec.diffFingerprint === discovery.currentDiffFingerprint,
  );
}

function verdictTone(record: LocalPairedVerificationRecord) {
  if (record.regressed || record.verdict === 'still-failing') return 'error';
  if (record.verdict === 'improved' || record.verdict === 'regression-clean') return 'success';
  return 'warning';
}

export function StepColumn({ title, subtitle, steps }: {
  title: string; subtitle: string; steps: LocalCommandExecutionStep[];
}) {
  return <div className="lcw-verify-col">
    <div className="lcw-verify-col-head">
      <strong>{title}</strong>
      <small>{subtitle}</small>
    </div>
    <ul className="lcw-verify-steps">
      {steps.map((step, idx) => (
        <li key={`${step.command}-${idx}`}>
          <div className="lcw-verify-step-top">
            <span className="lcw-badge" data-tone={step.ok ? 'success' : 'error'}>
              {step.ok ? 'EXIT 0 · 通过' : step.aborted ? '已中止' : step.timedOut ? 'TIMEOUT' : `EXIT ${step.exitCode ?? 'ERR'}`}
            </span>
            <span className="lcw-stage-tag">{step.role === 'target' ? '目标命令' : '回归保护'}</span>
            <small>{step.durationMs} ms</small>
          </div>
          <code className="lcw-verify-cmd">{step.command}</code>
          {(step.stdoutExcerpt || step.stderrExcerpt) && (
            <details className="lcw-verify-log">
              <summary>查看真实执行输出</summary>
              <pre><code>{[step.stdoutExcerpt, step.stderrExcerpt].filter(Boolean).join('\n')}</code></pre>
            </details>
          )}
        </li>
      ))}
    </ul>
  </div>;
}

export function LocalPairedVerificationDeck(props: LocalPairedVerificationDeckProps) {
  const { rootPath, headSha } = props.tree.workspace;
  // 切换仓库或 HEAD 就销毁旧表单和执行请求，确认状态只从新仓库的会话键恢复。
  return <MountedVerificationDeck key={JSON.stringify([rootPath, headSha])} {...props} />;
}

function MountedVerificationDeck({
  tree,
  workspaceRevision,
  selectedPaths,
  injectedTestCommands,
  injectedFailureSignal,
  onFocusFile,
  onEvidenceChange,
  onNotify,
}: LocalPairedVerificationDeckProps) {
  const router = useRouter();
  const { rootPath, headSha } = tree.workspace;
  const consentKey = `repocare.local.verify.consent:${rootPath}`;
  const [trusted, setTrusted] = useState(false);
  const [discovery, setDiscovery] = useState<LocalVerificationDiscovery | null>(null);
  const [discoveryError, setDiscoveryError] = useState('');
  const [checkedRevision, setCheckedRevision] = useState<number | null>(null);
  const [reload, setReload] = useState(0);
  const [recentRecords, setRecentRecords] = useState<LocalPairedVerificationRecord[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyRecordId, setHistoryRecordId] = useState<string | null>(null);
  const [targetOverride, setTargetCommand] = useState<string | null>(null);
  const [expectedSignalOverride, setExpectedSignal] = useState<string | null>(null);
  const [regressionOverride, setRegressionInput] = useState<string | null>(null);
  const [isolationOverride, setIsolationMode] = useState<LocalVerificationIsolationMode | null>(null);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState('');
  const [cancelled, setCancelled] = useState(false);
  const [diagnosingId, setDiagnosingId] = useState<string | null>(null);
  const [diagnosisByRecord, setDiagnosisByRecord] = useState<Record<string, LocalRegressionDiagnosis>>({});
  const discoveryRequest = useRef<AbortController | null>(null);
  const runRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    try { setTrusted(sessionStorage.getItem(consentKey) === 'yes'); }
    catch { /* 浏览器禁用存储时允许仅在当前表单中确认。 */ }
  }, [consentKey]);

  function saveConsent(checked: boolean) {
    setTrusted(checked);
    try {
      if (checked) sessionStorage.setItem(consentKey, 'yes');
      else sessionStorage.removeItem(consentKey);
    } catch { /* 浏览器禁用存储时不跨挂载保留确认。 */ }
  }

  useEffect(() => {
    if (!injectedTestCommands?.length) return;
    setTargetCommand(injectedTestCommands[0]);
    if (injectedTestCommands.length > 1) {
      setRegressionInput(injectedTestCommands.slice(1).join('\n'));
    }
  }, [injectedTestCommands]);

  useEffect(() => {
    if (injectedFailureSignal === undefined || injectedFailureSignal === null) return;
    setExpectedSignal(injectedFailureSignal);
  }, [injectedFailureSignal]);

  const loadDiscovery = useCallback(async () => {
    discoveryRequest.current?.abort();
    const controller = new AbortController();
    discoveryRequest.current = controller;
    setCheckedRevision(null);
    setDiscoveryError('');
    try {
      const data = await verificationRequest<DiscoveryResponse>({ cache: 'no-store', signal: controller.signal });
      if (controller.signal.aborted) return;
      if (!data.discovery || data.discovery.rootPath !== rootPath || (data.discovery.headSha && data.discovery.headSha !== headSha)) {
        throw new Error('当前挂载工作树已变更，请刷新工作树后重试。');
      }
      const latest = data.latestRecord;
      const history = (data.recentRecords ?? []).filter(rec => rec.rootPath === rootPath && rec.id !== latest?.id);
      setRecentRecords(latest?.rootPath === rootPath ? [latest, ...history] : history);
      setDiscovery(data.discovery);
      setCheckedRevision(workspaceRevision);
    } catch (cause) {
      if (!controller.signal.aborted) setDiscoveryError(errorText(cause));
    }
  }, [rootPath, headSha, workspaceRevision]);

  useEffect(() => {
    void loadDiscovery();
    return () => discoveryRequest.current?.abort();
  }, [loadDiscovery, reload]);

  useEffect(() => () => {
    runRequest.current?.abort();
    runRequest.current = null;
  }, []);

  const savedPref = discovery?.savedPreference;
  const targetCommand = targetOverride ?? savedPref?.targetCommand ?? discovery?.candidates[0]?.command ?? '';
  const expectedSignal = expectedSignalOverride ?? savedPref?.expectedBaselineFailureSignal ?? '';
  const regressionInput =
    regressionOverride ??
    (savedPref?.regressionCommands?.length
      ? savedPref.regressionCommands.join('\n')
      : discovery?.recommendedRegressionCommands.join('\n') ?? '');
  const isolationMode: LocalVerificationIsolationMode =
    isolationOverride ??
    (savedPref?.isolationMode === 'docker-offline' && discovery?.dockerAvailable ? 'docker-offline' : 'host-worktree');
  const latestRecord = recentRecords[0] ?? null;
  const planReady = checkedRevision === workspaceRevision;
  const verifyFingerprintMatched = Boolean(planReady && latestRecord && matchesWorktree(latestRecord, headSha, discovery));
  // 历史详情只影响面板的展示。即使查看旧的通过回执，当前指纹的回归仍阻断交付。
  // 读取失败时保留已知的回归，并暂停附带通过回执，直至新指纹核对成功。
  // 只让当前工作树最新回执决定门禁。历史列表中的旧回归不能遮蔽新的通过回执。
  const blockingRegressedVerify = latestRecord?.regressed && matchesWorktree(latestRecord, headSha, discovery)
    ? latestRecord
    : null;
  const displayRecord = recentRecords.find(rec => rec.id === historyRecordId) ?? latestRecord;
  const activeDiagnosis = displayRecord ? diagnosisByRecord[displayRecord.id] ?? null : null;

  useEffect(() => {
    onEvidenceChange({ latestRecord, verifyFingerprintMatched, blockingRegressedVerify });
  }, [onEvidenceChange, latestRecord, verifyFingerprintMatched, blockingRegressedVerify]);

  function abortVerification() {
    runRequest.current?.abort();
    setCancelled(true);
  }

  async function handleDiagnoseRegression(record: LocalPairedVerificationRecord) {
    if (diagnosingId) return;
    setDiagnosingId(record.id);
    try {
      const { diagnosis } = await api<{ diagnosis: LocalRegressionDiagnosis }>(LOCAL_AI, {
        action: 'diagnose-regression',
        verificationId: record.id,
      });
      setDiagnosisByRecord(prev => ({ ...prev, [record.id]: diagnosis }));
      onNotify?.('已完成回归与失败根因诊断。', 'success');
    } catch (cause) {
      onNotify?.(errorText(cause), 'error');
    } finally {
      setDiagnosingId(null);
    }
  }

  function handleSendRegressionToChat(record: LocalPairedVerificationRecord, diagnosis: LocalRegressionDiagnosis | null) {
    const failedSteps = record.candidateSteps.filter(s => !s.ok);
    const logExcerpt = failedSteps
      .map(s => `命令：${s.command}（退出码 ${s.exitCode ?? 'ERR'}）\n${[s.stdoutExcerpt, s.stderrExcerpt].filter(Boolean).join('\n').slice(0, 1200)}`)
      .join('\n\n');
    stageChatHandoff({
      posture: 'code-review',
      attachedFile: diagnosis?.implicatedFiles[0]?.path || record.includedPaths[0],
      prompt: [
        `本机双版同测试对照出现失败/回归（结论：${record.verdictTitle}），请帮我定位并给出最小修复补丁：`,
        diagnosis ? `已初步定位根因：${diagnosis.likelyRootCause}` : '',
        `涉及改动文件：${record.includedPaths.join('、')}`,
        `真实失败输出摘要：\n${logExcerpt}`,
      ].filter(Boolean).join('\n\n'),
    });
    router.push('/chat?handoff=1&zone=local');
  }

  async function handleRunPairedVerify(event: FormEvent) {
    event.preventDefault();
    const consentOk = isolationMode === 'docker-offline' || trusted;
    if (runRequest.current || !consentOk || !planReady || !discovery?.available || !targetCommand.trim() || tree.clean) return;
    const controller = new AbortController();
    runRequest.current = controller;
    setRunning(true);
    setCancelled(false);
    setRunError('');
    try {
      const regressionCommands = regressionInput.split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line && line !== targetCommand.trim());
      const payload: LocalPairedVerificationInput = {
        targetCommand: targetCommand.trim(),
        expectedBaselineFailureSignal: expectedSignal.trim() || undefined,
        regressionCommands: regressionCommands.length ? regressionCommands : undefined,
        paths: selectedPaths.length ? selectedPaths : undefined,
        isolationMode,
      };
      const { record } = await verificationRequest<{ record: LocalPairedVerificationRecord }>({
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (record.rootPath !== rootPath || record.headSha !== headSha) throw new Error('验证回执来自已切换的工作树，请刷新工作树。');
      discoveryRequest.current?.abort();
      setCheckedRevision(null);
      setRecentRecords(previous => [record, ...previous.filter(item => item.id !== record.id)].slice(0, 6));
      setHistoryRecordId(null);
      // POST 回执可能只覆盖所选文件。重新读取逐条比对结果，尤其避免误附带部分路径的回执。
      setReload(previous => previous + 1);
      if (record.regressed) onNotify?.('双版对照检出正常行为回归，已触发交付阻断。', 'error');
      else onNotify?.(`本机临时工作树双版对照完成：${record.verdictTitle}`, 'success');
    } catch (cause) {
      if (!controller.signal.aborted) {
        const message = errorText(cause);
        setRunError(message);
        onNotify?.(message, 'error');
      }
    } finally {
      if (runRequest.current === controller) {
        runRequest.current = null;
        setRunning(false);
      }
    }
  }

  return <section className="lcw-card lcw-verify-deck" id="lcw-paired-verify-section" aria-label="本机双版同测试回归对照">
    <header className="lcw-section-head">
      <div>
        <h2><FlaskConical size={17} aria-hidden="true" />本机 HEAD 基线 vs 工作树多语言双版同测试对照</h2>
        <span className="lcw-badge">Node · Python · Go · Rust 本机工作树对照</span>
      </div>
      <div className="lcw-verify-head-right">
        {selectedPaths.length > 0 && (
          <small>限定验证已选 {selectedPaths.length} 个文件</small>
        )}
        {recentRecords.length > 1 && (
          <button
            type="button"
            className="lcw-btn lcw-small lcw-plain"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen(prev => !prev)}
          >
            <History size={13} aria-hidden="true" />
            近期验证记录 ({recentRecords.length})
            {historyOpen ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
          </button>
        )}
      </div>
    </header>
    <p className="lcw-verify-desc">
      {discovery?.executionDisclaimer || '测试在宿主机上的独立临时 Git 工作树中执行，使用当前进程权限（非断网容器沙箱）。'}
      对 <code>HEAD ({headSha.slice(0, 8)})</code> 与当前未提交改动运行同一组测试。若原版通过而候选版失败，系统将阻断本地提交与远端交付。
    </p>

    {historyOpen && recentRecords.length > 0 && (
      <div className="lcw-verify-history" aria-label="本机近期双版验证回执历史">
        {recentRecords.map(rec => {
          const active = displayRecord?.id === rec.id;
          const matched = matchesWorktree(rec, headSha, discovery);
          return (
            <button
              key={rec.id}
              type="button"
              className="lcw-history-chip"
              data-active={active}
              aria-pressed={active}
              onClick={() => setHistoryRecordId(rec.id)}
            >
              <span className="lcw-badge" data-tone={verdictTone(rec)}>{rec.regressed ? '检出回归' : rec.verdict}</span>
              <code>{rec.branch}@{rec.headSha.slice(0, 7)}</code>
              <span>{rec.verdictTitle}</span>
              {!matched && <small className="lcw-badge" data-tone="warning">代码已变动 · 指纹已过期</small>}
              <small>{rec.totalDurationMs} ms</small>
            </button>
          );
        })}
      </div>
    )}

    {discoveryError && (
      <div className="lcw-notice" data-tone="error" role="alert">
        <span>读取本机验证计划失败：{discoveryError}</span>
        <button type="button" className="lcw-btn lcw-small" onClick={() => void loadDiscovery()}>重试读取验证计划</button>
      </div>
    )}
    {tree.clean ? (
      <p className="lcw-notice">当前工作树干净无未提交修改，产生代码改动后可在此执行双版对照验证。</p>
    ) : discovery && !discovery.available ? (
      <p className="lcw-notice" data-tone="warning">{discovery.reason || '当前仓库暂无法运行双版对照。'}</p>
    ) : (
      <form className="lcw-verify-form" onSubmit={handleRunPairedVerify}>
        {discovery && discovery.candidates.length > 0 && (
          <div className="lcw-verify-presets">
            <span>检测到的测试入口{savedPref ? '（已自动记住本仓上次命令）' : ''}：</span>
            {discovery.candidates.slice(0, 6).map(cand => (
              <button
                key={cand.id}
                type="button"
                className="lcw-btn lcw-small"
                disabled={running}
                onClick={() => setTargetCommand(cand.command)}
              >
                {cand.source === 'ci-workflow' && <Workflow size={11} aria-hidden="true" />}
                {cand.label}：<code>{cand.command}</code>
              </button>
            ))}
          </div>
        )}
        <div className="lcw-isolation-bar" role="group" aria-label="双版验证执行隔离模式">
          <span className="lcw-isolation-label"><Box size={13} aria-hidden="true" />隔离模式：</span>
          <button
            type="button"
            className="lcw-type-chip"
            aria-pressed={isolationMode === 'host-worktree'}
            disabled={running}
            onClick={() => setIsolationMode('host-worktree')}
          >
            宿主机临时工作树（极速 · 复用本地依赖）
          </button>
          <button
            type="button"
            className="lcw-type-chip"
            aria-pressed={isolationMode === 'docker-offline'}
            disabled={running || !discovery?.dockerAvailable}
            title={discovery?.dockerAvailable ? '在断网受限容器中运行（--network=none --cap-drop=ALL）' : (discovery?.dockerReason || '未检测到可用本机 Docker 服务')}
            onClick={() => setIsolationMode('docker-offline')}
          >
            Docker 断网容器（--network=none）
          </button>
          {discovery && !discovery.dockerAvailable && (
            <small className="lcw-isolation-note">{discovery.dockerReason || '未检测到运行中的 Docker，已禁用容器模式（绝不静默回退）'}</small>
          )}
        </div>
        <div className="lcw-fields">
          <label className="lcw-field">
            <span>目标测试命令（受控白名单：node --test / npx tsx --test / vitest / pytest / unittest / go test / cargo test / npm test）</span>
            <input
              value={targetCommand}
              onChange={e => setTargetCommand(e.target.value)}
              placeholder="例如 node --test tests/target.test.mjs、pytest -q 或 go test ./..."
              required
              disabled={running}
            />
          </label>
          <label className="lcw-field">
            <span>预期 HEAD 原版故障断言信号（选填；留空则按日常防退化回归模式核验两版全通过）</span>
            <input
              value={expectedSignal}
              onChange={e => setExpectedSignal(e.target.value)}
              placeholder="若验证 Bug 修复，填入 HEAD 报错关键字（如 AssertionError / DIV_BY_ZERO）"
              disabled={running}
            />
          </label>
        </div>
        <label className="lcw-field">
          <span>额外正常行为回归保护命令（选填，每行一条；任一条在 HEAD 通过而在工作树失败即硬阻断）</span>
          <textarea
            className="lcw-verify-textarea"
            rows={2}
            value={regressionInput}
            onChange={e => setRegressionInput(e.target.value)}
            placeholder="例如 node --test tests/regression.test.mjs"
            disabled={running}
          />
        </label>
        {isolationMode === 'host-worktree' && (
          <label className="lcw-verify-consent">
            <input
              type="checkbox"
              checked={trusted}
              onChange={event => saveConsent(event.target.checked)}
              disabled={running}
            />
            <span>我确认当前本地仓库代码可信，知悉测试将在本机临时工作树进程权限下执行（非断网容器）</span>
          </label>
        )}
        {runError && <p className="lcw-notice" data-tone="error" role="alert">{runError}</p>}
        <div className="lcw-deliver-foot">
          <p>
            {isolationMode === 'docker-offline'
              ? '将以 --network=none --cap-drop=ALL 断网受限容器在两份隔离工作树中对照运行。'
              : '白名单中的测试运行器以 shell: false 启动，运行结束后清理临时工作树。'}
          </p>
          <button
            type="submit"
            className="lcw-btn lcw-primary"
            disabled={running || (isolationMode === 'host-worktree' && !trusted) || !targetCommand.trim() || !planReady}
          >
            <Play size={14} aria-hidden="true" />
            {running
              ? isolationMode === 'docker-offline'
                ? '正在 Docker 断网容器运行双版对照…'
                : '正在临时工作树运行双版测试…'
              : isolationMode === 'docker-offline'
                ? '在 Docker 断网容器运行双版对照'
                : '在临时工作树运行双版对照'}
          </button>
        </div>
      </form>
    )}

    {cancelled && <p className="lcw-notice" role="status">已请求中止本次验证。</p>}
    {running && (
      <button type="button" className="lcw-btn" onClick={abortVerification}>
        <Square size={13} aria-hidden="true" />中止验证
      </button>
    )}

    {displayRecord && (
      <div className="lcw-verify-result" data-tone={verdictTone(displayRecord)}>
        <div className="lcw-verify-verdict">
          <div>
            <span className="lcw-badge" data-tone={verdictTone(displayRecord)}>
              {displayRecord.regressed ? <><ShieldAlert size={13} aria-hidden="true" />检出回归</> : displayRecord.verdict.toUpperCase()}
            </span>
            <strong>{displayRecord.verdictTitle}</strong>
            {!matchesWorktree(displayRecord, headSha, discovery) && (
              <span className="lcw-badge" data-tone="warning">代码已变动 · 指纹已过期</span>
            )}
          </div>
          <small>
            {displayRecord.executionIsolation === 'docker-offline' ? 'Docker 断网容器 · ' : '宿主机工作树 · '}
            总耗时 {displayRecord.totalDurationMs} ms · 指纹 {displayRecord.diffFingerprint.slice(0, 10)}
          </small>
        </div>
        <p className="lcw-verify-detail">{displayRecord.verdictDetail}</p>
        {displayRecord.regressedCommands.length > 0 && (
          <p className="lcw-notice" data-tone="error">
            <AlertTriangle size={14} aria-hidden="true" />
            发生退化的正常行为命令：<code>{displayRecord.regressedCommands.join(' ； ')}</code>
          </p>
        )}
        {(displayRecord.regressed || displayRecord.verdict === 'still-failing' || displayRecord.candidateSteps.some(s => !s.ok)) && (
          <div className="lcw-diag-toolbar">
            <button
              type="button"
              className="lcw-btn lcw-small lcw-primary"
              disabled={diagnosingId !== null}
              onClick={() => void handleDiagnoseRegression(displayRecord)}
            >
              <Stethoscope size={13} aria-hidden="true" />
              {diagnosingId === displayRecord.id ? '正在对比基线与失败日志诊断根因…' : activeDiagnosis ? '重新诊断失败根因' : 'AI 诊断回归与失败根因'}
            </button>
            <button
              type="button"
              className="lcw-btn lcw-small"
              onClick={() => handleSendRegressionToChat(displayRecord, activeDiagnosis)}
            >
              <MessageSquareCode size={13} aria-hidden="true" />带失败日志进智能体台深挖
            </button>
          </div>
        )}
        {activeDiagnosis && (
          <div className="lcw-diag-card" role="region" aria-label="回归与失败根因诊断结果">
            <div className="lcw-diag-head">
              <strong><Stethoscope size={13} aria-hidden="true" />根因定位摘要</strong>
              <span className="lcw-badge">
                <Cpu size={11} aria-hidden="true" />
                {activeDiagnosis.engineMode === 'ai-model' ? activeDiagnosis.modelLabel || 'AI 诊断' : '日志与依赖图归因引擎'}
              </span>
            </div>
            <p>{activeDiagnosis.summary}</p>
            <p className="lcw-diag-root"><strong>可能根因：</strong>{activeDiagnosis.likelyRootCause}</p>
            {activeDiagnosis.implicatedFiles.length > 0 && (
              <div className="lcw-diag-files">
                <span>高嫌疑定位点：</span>
                {activeDiagnosis.implicatedFiles.map((item, idx) => (
                  <span key={`${item.path}-${idx}`} className="lcw-issue-path-group">
                    <button
                      type="button"
                      className="lcw-path-chip"
                      onClick={() => onFocusFile?.(item.path)}
                      title={item.reason}
                    >
                      <code>{item.path}{item.line ? `:${item.line}` : ''}</code>
                    </button>
                    <button
                      type="button"
                      className="lcw-link-btn"
                      onClick={() => {
                        const res = openFileInIde(rootPath, item.path, item.line);
                        if (!res.ok) onNotify?.('无法打开本机编辑器。', 'error');
                      }}
                    >
                      <Code2 size={11} aria-hidden="true" />IDE
                    </button>
                  </span>
                ))}
              </div>
            )}
            {activeDiagnosis.failedAssertions.length > 0 && (
              <details className="lcw-verify-log">
                <summary>命中的关键断言与报错行（{activeDiagnosis.failedAssertions.length}）</summary>
                <pre><code>{activeDiagnosis.failedAssertions.join('\n')}</code></pre>
              </details>
            )}
            {activeDiagnosis.suggestedActions.length > 0 && (
              <ol className="lcw-diag-steps">
                {activeDiagnosis.suggestedActions.map((step, i) => <li key={i}>{step}</li>)}
              </ol>
            )}
          </div>
        )}
        <div className="lcw-verify-grid">
          <StepColumn
            title={`原版基线（HEAD ${displayRecord.headSha.slice(0, 7)}）`}
            subtitle="未叠加工作树修改的干净快照"
            steps={displayRecord.baselineSteps}
          />
          <StepColumn
            title={`候选工作树（${displayRecord.includedPaths.length} 个变更文件）`}
            subtitle="叠加未提交修改后的临时工作树"
            steps={displayRecord.candidateSteps}
          />
        </div>
      </div>
    )}
  </section>;
}

