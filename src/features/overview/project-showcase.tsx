'use client';

import Link from 'next/link';
import { useState } from 'react';
import { ArrowRight, ArrowUpRight, Code2 } from 'lucide-react';
import type { ProjectSourceKind } from '@/contracts/studio';
import { BrandMark } from '../../shared/components/brand-mark';
import { RepoExhibit, maintenanceSections as sections } from './repo-exhibit';
import './project-showcase.css';

export interface ShowcaseProject {
  fullName: string;
  branch: string;
  sha: string;
  runId: string;
  hasReport?: boolean;
  sourceKind?: ProjectSourceKind;
  draftCount: number;
  issues: number | null;
  pulls: number | null;
  countsLoading: boolean;
  checks: {
    pass: number;
    needsAttention: number;
    unknown: number;
    docsNeedsAttention: number;
    total?: number;
  };
}

/**
 * 顶部第一视觉核心：Three.js 3D 项目维护地图舞台。
 * 左侧聚焦当前选中模块的实时脉搏与一键直达入口，右侧承载可旋转交互的 3D 仓库雕塑。
 */
export function ProjectShowcase({ project }: { project: ShowcaseProject | null }) {
  const [selected, setSelected] = useState(3);
  const active = sections[selected];
  const hasReport = project !== null && project.hasReport !== false;

  const totals: (number | null)[] = !project ? sections.map(() => null) : hasReport
    ? [project.issues, project.pulls, project.draftCount, project.checks.needsAttention]
    : [
        project.issues,
        project.pulls,
        project.draftCount > 0 ? project.draftCount : null,
        null,
      ];

  const currentTotal = totals[selected];
  const unitText =
    !project ? '待连接项目' : currentTotal === null
      ? project.countsLoading
        ? '正在读取'
        : !hasReport && selected === 3
          ? '待首次体检解锁'
          : '暂不可用'
      : selected === 0
        ? '条开放 Issue'
        : selected === 1
          ? '项开放 PR'
          : active.unit;

  let headline: string;
  if (!project) {
    headline = '项目维护地图';
  } else if (!hasReport) {
    headline = '已连接仓库，等待首次体检快照';
  } else if (project.checks.needsAttention > 0) {
    headline = `${project.checks.needsAttention} 项治理与工程问题待处理`;
  } else if (project.checks.unknown === 0 && project.checks.pass > 0) {
    headline = '当前快照所列检查项均已通过';
  } else {
    headline = `${project.checks.unknown} 项检查待人工核实`;
  }

  const primaryHref = !project ? '#connect-project' :
    selected === 3
      ? hasReport && project.runId
        ? `/audit?run=${project.runId}`
        : '/audit?new=1'
      : active.href;

  const primaryCtaLabel = !project ? '连接项目' :
    selected === 3
      ? hasReport
        ? '查看体检报告'
        : '发起首次项目体检'
      : `进入${active.name}`;

  return (
    <section className="care-showcase" aria-label="项目维护地图">
      <div className="care-intro">
        <div className="care-signature">
          <BrandMark size={22} />
          <span>RepoCare</span>
          <span className="care-demo">{!project ? '地图预览' : hasReport ? '3D 空间态势' : '待建立快照'}</span>
        </div>

        <h2>{headline}</h2>

        <p className="care-repo-sub">
          {project?.fullName || '尚未连接项目'}
          <span>{!project ? ' · 选择节点了解维护模块' : hasReport ? (project.sourceKind === 'sample' ? ' · 内置示例快照' : project.sourceKind === 'local' ? ' · 本地导入快照' : ' · 固定提交快照') : ' · 先行探索 3D 维护模块'}</span>
        </p>

        <div className="care-detail" aria-live="polite" key={selected}>
          <span className="care-detail-label">
            <i className={`care-focus-dot is-mod-${selected}`} aria-hidden="true" />
            <active.icon size={15} />
            {active.name}
          </span>

          <div className="care-detail-number">
            {currentTotal ?? '—'}
            <span>{unitText}</span>
          </div>

          <p>
            {project && !hasReport && selected === 3
              ? '在固定提交上运行规范与代码扫描，点亮全部健康指标与修复建议。'
              : active.description}
          </p>

          <div className="care-detail-actions">
            <Link className="care-primary-link" href={primaryHref}>
              <span>{primaryCtaLabel}</span>
              {hasReport ? <ArrowUpRight size={15} /> : <ArrowRight size={15} />}
            </Link>
            {selected === 3 && hasReport && project.checks.needsAttention > 0 && (
              <Link className="care-studio-link" href="/studio?mode=code-review">
                <Code2 size={13} aria-hidden="true" />
                <span>代码审查台</span>
              </Link>
            )}
          </div>
        </div>

        <p className="care-trust">
          {!project ? '未读取仓库数据；连接项目后显示实际指标。' : hasReport && project.sha ? (
            <>
              {project.sourceKind === 'sample' || project.sourceKind === 'local' ? '快照' : '提交'} <code>{project.sha.slice(0, 7)}</code> · {project.branch}
            </>
          ) : (
            <>
              分支 <code>{project.branch}</code> · 尚未生成体检快照
            </>
          )}
        </p>
      </div>

      <RepoExhibit
        selected={selected}
        onSelect={setSelected}
        totals={totals}
        projectName={project?.fullName || 'RepoCare'}
        branch={project?.branch || '地图预览'}
      />
    </section>
  );
}
