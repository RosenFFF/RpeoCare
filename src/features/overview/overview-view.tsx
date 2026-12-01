'use client';

import Link from 'next/link';
import dynamic from 'next/dynamic';
import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  CheckCheck,
  CircleDot,
  Clock3,
  FileCode2,
  FileText,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  LoaderCircle,
  RefreshCw,
  Route,
  ScanLine,
  ShieldAlert,
} from 'lucide-react';
import { ProjectActivityPanel } from '@/features/workbench/project-activity';
import { ProjectConnection } from '@/features/workbench/project-connection';
import { useWorkbench } from '@/features/workbench/client';
import { ProjectShowcase, type ShowcaseProject } from './project-showcase';
import type { CheckResult } from '@/contracts/audit';
import type { Project } from '@/contracts/workbench';
import { useOverview } from './use-overview';
import './overview.css';

const OverviewInsights = dynamic(
  () => import('./overview-insights').then((module) => module.OverviewInsights),
  {
    ssr: false,
    loading: () => (
      <div className="oi-loading" role="status">
        正在载入健康脉搏图表…
      </div>
    ),
  },
);

interface PainPointItem {
  id: string;
  title: string;
  fileTarget: string;
  impact: string;
  href: string;
  category: CheckResult['category'];
  isCodeRisk: boolean;
}

function resolvePainPointItem(check: CheckResult, runId: string): PainPointItem {
  const realEvidenceFile = check.evidence.find(
    (ev) => ev.path && ev.path !== '/' && !ev.path.startsWith('http'),
  )?.path;

  const fallbackFiles: Record<string, string> = {
    readme: 'README.md',
    license: 'LICENSE',
    contributing: 'CONTRIBUTING.md',
    'issue-template': '.github/ISSUE_TEMPLATE/',
    'pr-template': '.github/pull_request_template.md',
    ci: '.github/workflows/ci.yml',
    'test-entry': 'package.json · test',
    'code-style': 'eslint.config.mjs',
  };

  const fileTarget = realEvidenceFile || fallbackFiles[check.id] || `${check.category}配置`;

  const plainImpactMap: Record<string, string> = {
    'test-entry': '缺少可一键执行的自动化测试入口，改动合并前难以快速回归验证。',
    ci: '尚未配置持续集成流水线，Pull Request 缺乏自动化构建与质量门禁。',
    'code-style': '缺少统一的静态检查与格式化规则，协作开发易引入隐性缺陷。',
    readme: '缺少开箱即用的项目说明与启动步骤，新成员理解与运行成本较高。',
    license: '根目录未声明开源许可证文件，代码复用与分发边界尚不明确。',
    contributing: '尚未说明本地开发与验证流程，外部贡献者缺少统一协作指引。',
    'issue-template': '缺少结构化问题反馈模板，容易遗漏复现步骤与关键环境信息。',
    'pr-template': '缺少变更自检模板，审阅合并时难以快速核对影响范围与测试记录。',
  };

  const rawImpact = plainImpactMap[check.id] || check.summary.replace(/\s+/g, ' ').trim();
  const impact = rawImpact.length > 76 ? `${rawImpact.slice(0, 75)}…` : rawImpact;

  const fingerprint = `${check.id} ${check.title} ${check.summary}`.toLowerCase();
  const studioSourceFile =
    realEvidenceFile && !realEvidenceFile.startsWith('.github/') ? realEvidenceFile : undefined;

  const isUnitTest =
    check.id === 'test-entry' ||
    /test|单测|单元测试|断言|覆盖率|vitest|jest|pytest/.test(fingerprint);
  const isApiDoc = /openapi|swagger|接口文档|路由契约/.test(fingerprint);
  const isCodeOrEngineering =
    check.category === '工程' ||
    check.source === 'agent' ||
    /sql|注入|xss|漏洞|安全|鉴权|认证|守卫|分页|越界|异常|耦合|lint|code-style|review|泄漏/.test(
      fingerprint,
    );

  let href: string;
  if (check.source === 'agent' && studioSourceFile) {
    const query = new URLSearchParams({ file: studioSourceFile });
    if (isApiDoc) query.set('panel', 'api');
    else if (isUnitTest) query.set('panel', 'testing');
    href = `/studio?${query}`;
  } else {
    const query = new URLSearchParams({ run: runId, tab: 'report', check: check.id });
    href = `/audit?${query}`;
  }

  return {
    id: check.id,
    title: check.title,
    fileTarget,
    impact,
    href,
    category: check.category,
    isCodeRisk: isCodeOrEngineering || isUnitTest,
  };
}

function RepositoryBadge({ project }: { project: Project }) {
  const repoUrl = (project.sourceKind === 'local' && project.connectedRepoUrl) || project.repoUrl;
  if (project.sourceKind === 'sample' || repoUrl.startsWith('https://github.com/local-workspace/')) return null;

  const host = repoUrl.match(/^https?:\/\/(gitee|github)\.com\//i)?.[1].toLowerCase();
  const provider = project.sourceKind === 'gitee' ? 'gitee' : host ?? project.provider;
  if (!provider) return null;
  const label = provider === 'gitee' ? 'Gitee 仓库' : 'GitHub 仓库';
  if (host !== provider) return <span className="chip">{label}</span>;

  return (
    <a className="chip" href={repoUrl} target="_blank" rel="noopener noreferrer">
      {label}<ArrowUpRight size={12} aria-hidden="true" />
    </a>
  );
}

function RepositoryHeading({ project, branch, sha }: { project: Project; branch?: string; sha?: string }) {
  return (
    <div>
      <h1>{project.fullName.split('/').filter(Boolean).pop() || project.fullName}</h1>
      <p className="ov-subtitle-meta">
        <span>{project.fullName}</span>
        <RepositoryBadge project={project} />
        <i aria-hidden="true">·</i>
        <span><GitBranch size={12} aria-hidden="true" />{branch || project.branch || '默认分支'}</span>
        {sha && <>
          <i aria-hidden="true">·</i>
          <span className="is-mono"><GitCommitHorizontal size={12} aria-hidden="true" />{sha.slice(0, 7)}</span>
        </>}
      </p>
    </div>
  );
}

export function OverviewView() {
  const { overview, error, retry: refreshOverview, counts: loadedCounts, countsLoading } = useOverview();
  const { data: workbench, refresh: refreshWorkbench } = useWorkbench();
  const [showAllPainPoints, setShowAllPainPoints] = useState(false);

  const activeProject = workbench?.remoteProject ?? workbench?.project ?? overview?.project;
  const scopeMismatch = Boolean(overview && activeProject && (
    activeProject.repoUrl !== overview.project?.repoUrl ||
    (activeProject.branch || '') !== (overview.project?.branch || '')
  ));
  // The overview also polls for selections made in another tab.
  useEffect(() => {
    if (scopeMismatch) void refreshWorkbench();
  }, [scopeMismatch, overview?.project?.repoUrl, overview?.project?.branch, refreshWorkbench]);

  function retry() {
    refreshOverview();
    void refreshWorkbench();
  }
  const counts = loadedCounts || { issues: null, pulls: null };
  const report = overview?.report;

  if (error && !overview) {
    return (
      <section className="overview-empty" role="alert">
        <h1>暂时无法读取项目概览</h1>
        <p>{error}</p>
        <button className="button button-primary" onClick={retry}>
          重新读取
        </button>
      </section>
    );
  }

  if (!overview) {
    return (
      <div className="overview-empty">
        <span className="aw-spin" aria-hidden="true" />
        正在读取项目概览…
      </div>
    );
  }

  if (activeProject && scopeMismatch) {
    return (
      <>
        <div className="overview-heading"><RepositoryHeading project={activeProject} /></div>
        <div className="overview-run-status" role="status">
          <span>正在同步当前仓库和分支的概览…</span>
          <button type="button" className="button button-secondary" onClick={retry}><RefreshCw size={13} />重新读取</button>
        </div>
      </>
    );
  }

  const localWorkspaceLink = (
    <Link
      href="/local"
      className="button button-ghost"
      title={workbench?.localProject ? `打开本地工作树 · ${workbench.localProject.repoName}（Alt + 1）` : '打开本地开发空间（Alt + 1）'}
    >
      <FolderGit2 size={16} aria-hidden="true" />
      本地开发
    </Link>
  );

  if (!activeProject || (activeProject.sourceKind === 'sample' && !report) || (activeProject.sourceKind === 'local' && !activeProject.connectedRepoUrl && !report)) {
    const disconnected = !activeProject;
    const connection = <ProjectConnection id="connect-project" hint={disconnected ? '先连接 GitHub 仓库，再开始体检或代码审查。' : undefined} />;
    return (
      <section className={disconnected ? 'ov-launch-shell ov-disconnected' : 'ov-launch-shell'}>
        <header className="ov-launch-header overview-heading">
          <h1>项目概览</h1>
          <div className="overview-actions">{localWorkspaceLink}</div>
        </header>
        {disconnected && connection}
        <ProjectShowcase project={null} />
        {!disconnected && connection}
      </section>
    );
  }

  const firstRunActive = Boolean(
    !report && overview.latestRun && ['queued', 'running'].includes(overview.latestRun.status),
  );

  // 分支 3：已连接项目但尚未生成首次体检报告——直接以诚实空指标快照渲染顶部 3D 维护地图！
  if (!report) {
    const standbyProject: ShowcaseProject = {
      fullName: activeProject.fullName,
      branch: activeProject.branch || '默认分支',
      sha: '',
      runId: '',
      hasReport: false,
      sourceKind: activeProject.sourceKind,
      draftCount: overview.draftCount,
      issues: counts.issues,
      pulls: counts.pulls,
      countsLoading,
      checks: {
        pass: 0,
        needsAttention: 0,
        unknown: 0,
        docsNeedsAttention: 0,
      },
    };

    return (
      <>
        <div className="overview-heading">
          <RepositoryHeading project={activeProject} />
          <div className="overview-actions">
            <Link href={firstRunActive && overview.latestRun ? `/audit?run=${overview.latestRun.id}` : '/audit?new=1'} className="button button-primary">
              <ScanLine size={16} />
              {firstRunActive ? '查看体检进度' : '发起首次体检'}
            </Link>
            <Link href="/evidence" className="button button-secondary">
              <FileText size={16} />
              查看验证案例
            </Link>
            {localWorkspaceLink}
          </div>
        </div>

        <ProjectShowcase project={standbyProject} />

        {firstRunActive && overview.latestRun && (
        <section className="ov-running-banner">
          <div className="ov-running-copy">
            <h2>项目体检正在进行中</h2>
            <p>
              体检完成后，可在维护地图查看 <code>{activeProject.fullName}</code> 本次扫描的提交及检查结果。
            </p>
            <Link className="button button-primary" href={`/audit?run=${overview.latestRun.id}`}>
              查看执行进度
              <ArrowRight size={15} />
            </Link>
          </div>
          <div className="ov-running-pulse" aria-hidden="true">
            <LoaderCircle size={34} className="aw-spin" />
          </div>
        </section>
        )}

        <ProjectActivityPanel
          key={`${activeProject.repoUrl}:${activeProject.branch || ''}`}
        />
      </>
    );
  }

  // 分支 4：完整主视图（拥有真实报告快照）——3D 地图舞台 ➔ 核心脉搏 ➔ 真实痛点直通车 ➔ 三联脉搏图表
  const checks = report.checks;
  const pass = checks.filter((check) => check.status === 'pass').length;
  const attentionChecks = checks.filter((check) => check.status === 'needs_attention');
  const attention = attentionChecks.length;
  const unknown = checks.filter((check) => check.status === 'unknown').length;

  const project: ShowcaseProject = {
    fullName: activeProject.fullName,
    branch: report.repository.branch,
    sha: report.repository.sha,
    runId: report.runId,
    hasReport: true,
    sourceKind: activeProject.sourceKind,
    draftCount: overview.draftCount,
    issues: counts.issues,
    pulls: counts.pulls,
    countsLoading,
    checks: {
      pass,
      needsAttention: attention,
      unknown,
      docsNeedsAttention: attentionChecks.filter((check) => check.category === '文档').length,
      total: checks.length,
    },
  };

  const openChecks = [
    ...attentionChecks.map(check => resolvePainPointItem(check, report.runId)).sort((left, right) => Number(right.isCodeRisk) - Number(left.isCodeRisk)),
    ...checks.filter(check => check.status === 'unknown').map(check => ({
      id: check.id, title: check.title, fileTarget: '待核实', impact: check.summary, isCodeRisk: false,
      href: `/audit?${new URLSearchParams({ run: report.runId, tab: 'report', check: check.id })}`,
    })),
  ];
  const visibleChecks = showAllPainPoints ? openChecks : openChecks.slice(0, 4);

  const journey = overview.journey;
  const journeyStale = Boolean(journey?.commitSha && journey.commitSha !== report.repository.sha);
  const journeyActive = Boolean(journey && ['queued', 'running'].includes(journey.status));
  const journeyPassed = Boolean(journey && journey.status === 'reproduced' && !journeyStale);
  const journeyBlocked = Boolean(
    journey &&
      ['not-reproduced', 'blocked', 'unsafe', 'failed'].includes(journey.status) &&
      !journeyStale,
  );
  const journeyReview = Boolean(journey?.status === 'awaiting-confirmation' && !journeyStale);
  const journeyLabel = journeyStale
    ? '需要重新验证'
    : journeyActive
      ? '贡献路径正在验证'
      : journeyPassed
        ? '贡献路径已走通'
        : journeyReview
          ? '演练计划待确认'
          : journey
            ? (
                {
                  'not-reproduced': '发现贡献阻塞',
                  blocked: 'Runner 环境阻塞',
                  unsafe: '计划未通过校验',
                  failed: '验证执行失败',
                  cancelled: '验证已取消',
                  draft: '正在准备计划',
                } as Record<string, string>
              )[journey.status] || '贡献路径演练'
            : '';

  return (
    <>
      <div className="overview-heading">
        <RepositoryHeading project={activeProject} branch={report.repository.branch} sha={report.repository.sha} />
        <div className="overview-actions">
          <Link href={`/audit?run=${report.runId}&tab=report`} className="button button-primary">
            <FileText size={16} />
            查看体检报告
          </Link>
          <Link href="/audit?new=1" className="button button-secondary">
            <ScanLine size={16} />
            重新体检
            <ArrowUpRight size={15} />
          </Link>
          {localWorkspaceLink}
        </div>
      </div>

      {error && (
        <div className="overview-run-status" role="status">
          <span>概览后台刷新暂时中断，当前保留上一份快照数据。</span>
          <button type="button" className="button button-secondary" onClick={retry}>
            <RefreshCw size={13} />
            重试刷新
          </button>
        </div>
      )}

      {overview.latestRun && overview.latestRun.id !== report.runId && (
        <div className="overview-run-status" role="status">
          <span>
            {['queued', 'running'].includes(overview.latestRun.status)
              ? '新体检正在进行，当前展示上一份成功报告。'
              : overview.latestRun.status === 'cancelled'
                ? '最新体检已取消，已保留上一份成功报告。'
                : '最新体检未完成，已保留上一份成功报告。'}
          </span>
          <Link href={`/audit?run=${overview.latestRun.id}`}>
            查看执行记录
            <ArrowRight size={14} />
          </Link>
        </div>
      )}

      {/* 第一视觉核心：Three.js 3D 项目维护地图 */}
      <ProjectShowcase project={project} />

      {/* 极简四联核心脉搏条（兼容自动化测试契约） */}
      <section className="overview-metrics ov-pulse-grid" aria-label="项目概况">
        <Link href={`/audit?run=${report.runId}&tab=report`} className="metric">
          <div className="metric-label">
            <ScanLine size={15} />
            维护基础
            <ArrowUpRight size={14} />
          </div>
          <div className="metric-number">
            {pass}
            <span>/ {checks.length}</span>
          </div>
          <small>
            项检查通过
            <span>{unknown ? `${unknown} 项待核实` : attention ? `${attention} 项待完善` : pass ? '所列项均通过' : '暂无检查'}</span>
          </small>
        </Link>

        <Link href="/issues" className="metric">
          <div className="metric-label">
            <CircleDot size={15} />
            Issue 分诊
            <ArrowUpRight size={14} />
          </div>
          <div className="metric-number">
            {counts.issues ?? '—'}
            {counts.issues !== null && <span className="metric-unit">条</span>}
          </div>
          <small>
            {countsLoading
              ? '正在读取…'
              : counts.issues === null
                ? '暂时无法读取'
                : '开放 Issue'}
          </small>
        </Link>

        <Link href="/pull-requests" className="metric">
          <div className="metric-label">
            <GitPullRequest size={15} />
            PR 检查
            <ArrowUpRight size={14} />
          </div>
          <div className="metric-number">
            {counts.pulls ?? '—'}
            {counts.pulls !== null && <span className="metric-unit">项</span>}
          </div>
          <small>
            {countsLoading
              ? '正在读取…'
              : counts.pulls === null
                ? '暂时无法读取'
                : '开放 PR'}
          </small>
        </Link>

        <Link href="/improvements" className="metric">
          <div className="metric-label">
            <FileText size={15} />
            草稿与交付
            <ArrowUpRight size={14} />
          </div>
          <div className="metric-number">
            {overview.draftCount}
            <span className="metric-unit">份</span>
          </div>
          <small>待确认改进草稿</small>
        </Link>
      </section>

      {project.sourceKind !== 'sample' && project.sourceKind !== 'local' && !countsLoading && (counts.issues === null || counts.pulls === null) && (
        <div className="ov-counts-retry">
          <span>部分远端协作计数暂不可用</span>
          <button type="button" onClick={retry}>
            <RefreshCw size={12} aria-hidden="true" />
            重试读取
          </button>
        </div>
      )}

      {/* 待处理工程事项：清晰列出问题文件与具体影响，点击直达处理页面 */}
      <section className="ov-runway" aria-labelledby="ov-runway-title">
        <header className="ov-runway-header">
          <div className="ov-runway-title-group">
            <h2 id="ov-runway-title">待核对的体检项</h2>
            {openChecks.length > 0 && (
              <span className="ov-runway-count">{openChecks.length} 项待处理</span>
            )}
          </div>
          <Link href={`/audit?run=${report.runId}&tab=report`} className="ov-runway-studio-entry">
            <span>完整体检报告</span>
            <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </header>

        {openChecks.length > 0 ? (
          <>
            <div className="ov-runway-list">
              {visibleChecks.map((item) => (
                <article
                  key={item.id}
                  className={`ov-runway-card ${item.isCodeRisk ? 'is-priority' : ''}`}
                >
                  <div className="ov-runway-main">
                    <div className="ov-runway-meta">
                      <span className={`ov-runway-badge ${item.isCodeRisk ? 'is-risk' : ''}`}>
                        {item.isCodeRisk ? (
                          <ShieldAlert size={13} aria-hidden="true" />
                        ) : (
                          <FileCode2 size={13} aria-hidden="true" />
                        )}
                        {item.title}
                      </span>
                      <code className="ov-runway-file">{item.fileTarget}</code>
                    </div>
                    <p className="ov-runway-impact">{item.impact}</p>
                  </div>

                  <Link href={item.href} className="ov-runway-cta">
                    <span>{item.isCodeRisk ? '去定位修复' : '核对依据'}</span>
                    <ArrowRight size={15} aria-hidden="true" />
                  </Link>
                </article>
              ))}
            </div>

            {openChecks.length > 4 && (
              <button
                type="button"
                className="ov-runway-more"
                onClick={() => setShowAllPainPoints((prev) => !prev)}
              >
                {showAllPainPoints
                  ? '收起部分事项'
                  : `展开其余 ${openChecks.length - 4} 项待办`}
              </button>
            )}
          </>
        ) : (
          <div className="ov-runway-clean">
            <CheckCheck size={18} aria-hidden="true" />
            <p>{checks.length ? '本次所列体检项均通过。此结果不等于项目没有缺陷。' : '当前报告未列出检查项。'}</p>
            <Link href="/studio?panel=testing">前往单元测试<ArrowRight size={14} aria-hidden="true" /></Link>
            <Link href="/issues">
              查看 Issue 反馈
              <ArrowRight size={14} aria-hidden="true" />
            </Link>
          </div>
        )}
      </section>

      {/* 第三视觉核心：大留白高对比度三联健康脉搏图表 */}
      <OverviewInsights key={report.runId} report={report} history={overview.history} />

      {/* 仅在真实存在贡献路径验证记录时展示精简演练横条 */}
      {journey && (
        <Link
          className={`overview-journey ${
            journeyPassed
              ? 'is-passed'
              : journeyActive
                ? 'is-active'
                : journeyReview
                  ? 'is-review'
                  : journeyBlocked
                    ? 'is-blocked'
                    : ''
          }`}
          href={`/audit?run=${report.runId}&tab=journey`}
        >
          <span className="overview-journey-icon">
            {journeyActive ? (
              <LoaderCircle size={19} className="aw-spin" />
            ) : journeyPassed ? (
              <CheckCheck size={19} />
            ) : journeyBlocked ? (
              <AlertTriangle size={19} />
            ) : journeyReview ? (
              <Clock3 size={19} />
            ) : (
              <Route size={19} />
            )}
          </span>
          <div className="ov-journey-main">
            <h2>{journeyLabel}</h2>
            <p>{journeyStale ? '提交已更新，建议在当前固定提交上重新演练。' : journey.progress}</p>
          </div>
          <span className="overview-journey-action">
            查看验证证据
            <ArrowRight size={15} />
          </span>
        </Link>
      )}

      {/* 近期维护记录与异步任务收尾 */}
      <div className="ov-activity-wrap">
        <ProjectActivityPanel
          key={`${activeProject.repoUrl}:${activeProject.branch || ''}`}
        />
      </div>
    </>
  );
}
