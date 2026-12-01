'use client';

import Link from 'next/link';
import { useId, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  Check,
  CircleHelp,
  FileText,
  RotateCcw,
  ScanLine,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  Cell,
  Pie,
  PieChart,
  PolarAngleAxis,
  PolarGrid,
  PolarRadiusAxis,
  Radar,
  RadarChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { AuditReport, Category, CheckStatus } from '@/contracts/audit';
import type { AuditHistoryPoint } from '@/contracts/overview';
import './overview-insights.css';

const statuses: { id: CheckStatus; label: string; color: string }[] = [
  { id: 'pass', label: '已通过', color: 'var(--oi-pass)' },
  { id: 'needs_attention', label: '待完善', color: 'var(--oi-attention)' },
  { id: 'unknown', label: '待核实', color: 'var(--oi-unknown)' },
];

const categories: Category[] = ['文档', '协作', '工程'];
const statusLabel = (status: CheckStatus) => statuses.find((item) => item.id === status)!.label;

const timestamp = (value: string) =>
  new Date(value).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

function reportHref(
  runId: string,
  category?: Category | null,
  status?: CheckStatus | null,
  check?: string,
) {
  const query = new URLSearchParams({ run: runId, tab: 'report' });
  if (category) query.set('category', category);
  if (status) query.set('status', status);
  if (check) query.set('check', check);
  return `/audit?${query}`;
}

interface RadarDimensionPoint {
  category: Category;
  passRate: number;
  knownRate: number;
  pass: number;
  total: number;
}

/**
 * 历史演进面积曲线卡：极简高对比度时序面积图，去除冗长脚注与折叠表格。
 */
function HistoryCard({ points }: { points: AuditHistoryPoint[] }) {
  const [metric, setMetric] = useState<CheckStatus>('pass');
  const gradId = `oi-area-${useId().replace(/:/g, '')}`;
  const chartData = points.map((point, index) => ({ ...point, order: index + 1 }));
  const latest = points.at(-1);
  const comparable =
    points.length > 1 &&
    points.every(
      (point) =>
        point.checkSet === latest?.checkSet && point.agentStatus === latest?.agentStatus,
    );
  const delta = comparable ? latest![metric] - points[0][metric] : null;
  const activeColor = statuses.find((item) => item.id === metric)!.color;

  return (
    <section className="oi-panel oi-history" aria-labelledby="oi-history-title">
      <header className="oi-panel-heading">
        <div>
          <h3 id="oi-history-title">历史演进曲线</h3>
          <p>{points.length ? `最近 ${points.length} 次快照` : '快照基线'}</p>
        </div>
        {delta !== null && (
          <span className={`oi-delta ${delta > 0 ? 'is-up' : delta < 0 ? 'is-down' : ''}`}>
            {delta > 0 ? (
              <ArrowUpRight size={13} />
            ) : delta < 0 ? (
              <ArrowDownRight size={13} />
            ) : null}
            {delta > 0 ? '+' : ''}
            {delta}
          </span>
        )}
      </header>

      <div className="oi-series-tabs" aria-label="切换演进指标">
        {statuses.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={metric === item.id}
            onClick={() => setMetric(item.id)}
          >
            <i className={`oi-dot is-${item.id}`} />
            {item.label}
          </button>
        ))}
      </div>

      {points.length ? (
        <div
          className="oi-line-chart"
          aria-label={`${statusLabel(metric)}数量，${points
            .map((point, index) => `第${index + 1}次${point[metric]}项`)
            .join('，')}`}
        >
          <ResponsiveContainer width="100%" height="100%" minWidth={0}>
            <AreaChart data={chartData} margin={{ top: 14, right: 12, bottom: 0, left: -28 }}>
              <defs>
                <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={activeColor} stopOpacity={0.26} />
                  <stop offset="100%" stopColor={activeColor} stopOpacity={0.01} />
                </linearGradient>
              </defs>
              <CartesianGrid vertical={false} stroke="var(--line)" strokeDasharray="3 5" />
              <XAxis
                dataKey="order"
                type="category"
                axisLine={false}
                tickLine={false}
                tick={{ fill: 'var(--muted)', fontSize: 11 }}
                tickFormatter={(value) => `#${value}`}
                minTickGap={12}
                dy={6}
              />
              <YAxis
                allowDecimals={false}
                domain={[0, 'auto']}
                axisLine={false}
                tickLine={false}
                tick={{ fill: 'var(--muted)', fontSize: 11 }}
              />
              <Tooltip
                cursor={{ stroke: 'var(--accent-border)', strokeDasharray: '3 3' }}
                content={({ active, payload }) => {
                  const point = payload?.[0]?.payload as AuditHistoryPoint | undefined;
                  return active && point ? (
                    <div className="oi-tooltip" role="status">
                      <strong>{timestamp(point.generatedAt)}</strong>
                      <span>提交 {point.sha.slice(0, 7)}</span>
                      <b>
                        {statusLabel(metric)} {point[metric]} / {point.total} 项
                      </b>
                    </div>
                  ) : null;
                }}
              />
              <Area
                type="monotone"
                dataKey={metric}
                name={statusLabel(metric)}
                stroke={activeColor}
                strokeWidth={2.4}
                strokeDasharray={metric === 'unknown' ? '5 4' : undefined}
                fill={`url(#${gradId})`}
                dot={{ r: 3.8, strokeWidth: 2, fill: 'var(--surface)' }}
                activeDot={{ r: 5.5, strokeWidth: 2.5, fill: 'var(--surface)' }}
                isAnimationActive={false}
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      ) : (
        <div className="oi-chart-empty">
          <ScanLine size={22} />
          <p>再次体检后自动绘制演进轨迹</p>
        </div>
      )}
    </section>
  );
}

/**
 * 极简三联可视化脉搏舱：
 * 1. 健康构成圆环
 * 2. 三维健康度雷达与分类条
 * 3. 历史演进面积曲线
 * 点击任意图表色块即可在下栏过滤对应检查事项。
 */
export function OverviewInsights({
  report,
  history = [],
}: {
  report: AuditReport;
  history?: AuditHistoryPoint[];
}) {
  const [status, setStatus] = useState<CheckStatus | null>(null);
  const [category, setCategory] = useState<Category | null>(null);
  const patternId = `oi-unknown-${useId().replace(/:/g, '')}`;

  const counts = { pass: 0, needs_attention: 0, unknown: 0 };
  for (const check of report.checks) counts[check.status] += 1;
  const total = report.checks.length;
  const passPercent = total > 0 ? Math.round((counts.pass / total) * 100) : 0;

  const slices = statuses
    .map((item) => ({ ...item, value: counts[item.id] }))
    .filter((item) => item.value > 0);

  const radarData: RadarDimensionPoint[] = categories.map((cat) => {
    const catChecks = report.checks.filter((check) => check.category === cat);
    const catPass = catChecks.filter((check) => check.status === 'pass').length;
    const catKnown = catChecks.filter((check) => check.status !== 'unknown').length;
    return {
      category: cat,
      passRate: catChecks.length > 0 ? Math.round((catPass / catChecks.length) * 100) : 0,
      knownRate: catChecks.length > 0 ? Math.round((catKnown / catChecks.length) * 100) : 0,
      pass: catPass,
      total: catChecks.length,
    };
  });

  const hasFilter = Boolean(status || category);
  const visible = report.checks.filter(
    (check) =>
      (!status || check.status === status) && (!category || check.category === category),
  );
  const prioritized = [...visible].sort((a, b) => {
    const rank: Record<CheckStatus, number> = { needs_attention: 0, unknown: 1, pass: 2 };
    return rank[a.status] - rank[b.status];
  });
  const filteredPreview = prioritized.slice(0, 6);

  const selectStatus = (next: CheckStatus) =>
    setStatus((previous) => (previous === next ? null : next));
  const selectedStatus = statuses.find((item) => item.id === status);

  return (
    <section className="oi-observatory" aria-labelledby="oi-title">
      <header className="oi-heading">
        <div>
          <h2 id="oi-title">健康脉搏与演进</h2>
        </div>
        <div className="oi-heading-meta">
          {hasFilter && (
            <button
              type="button"
              className="oi-active-filter"
              onClick={() => {
                setStatus(null);
                setCategory(null);
              }}
              aria-label="清除图表筛选"
            >
              <span>
                筛选：{category || '全部'} · {status ? statusLabel(status) : '全部'}
              </span>
              <RotateCcw size={12} aria-hidden="true" />
            </button>
          )}
          <span className="oi-pass-pill">
            通过率 <strong>{passPercent}%</strong>
          </span>
          <Link className="oi-full-report-link" href={reportHref(report.runId, category, status)}>
            完整报告
            <ArrowUpRight size={13} />
          </Link>
        </div>
      </header>

      <div className="oi-grid">
        {/* 卡片 1：健康构成圆环 */}
        <section className="oi-panel oi-composition" aria-labelledby="oi-composition-title">
          <header className="oi-panel-heading">
            <div>
              <h3 id="oi-composition-title">健康构成</h3>
              <p>共 {total} 项检查断言</p>
            </div>
          </header>

          <div className="oi-donut-stage">
            <div
              className="oi-donut"
              aria-label={statuses.map((item) => `${item.label}${counts[item.id]}项`).join('，')}
            >
              {total > 0 ? (
                <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                  <PieChart>
                    <defs>
                      <pattern
                        id={patternId}
                        width="7"
                        height="7"
                        patternUnits="userSpaceOnUse"
                        patternTransform="rotate(45)"
                      >
                        <rect width="7" height="7" fill="var(--oi-unknown)" />
                        <line
                          x1="0"
                          y1="0"
                          x2="0"
                          y2="7"
                          stroke="var(--surface)"
                          strokeWidth="2"
                        />
                      </pattern>
                    </defs>
                    <Pie
                      data={slices}
                      dataKey="value"
                      nameKey="label"
                      innerRadius="74%"
                      outerRadius="95%"
                      paddingAngle={slices.length > 1 ? 4 : 0}
                      cornerRadius={5}
                      stroke="none"
                      startAngle={90}
                      endAngle={-270}
                      isAnimationActive={false}
                      onClick={(_, index) => selectStatus(slices[index].id)}
                    >
                      {slices.map((item) => (
                        <Cell
                          key={item.id}
                          fill={item.id === 'unknown' ? `url(#${patternId})` : item.color}
                          opacity={!status || status === item.id ? 1 : 0.24}
                          cursor="pointer"
                        />
                      ))}
                    </Pie>
                  </PieChart>
                </ResponsiveContainer>
              ) : (
                <div className="oi-empty-ring" />
              )}
              <div className="oi-donut-label" aria-hidden="true">
                <strong>{status ? counts[status] : `${passPercent}%`}</strong>
                <span>{selectedStatus?.label || '整体通过率'}</span>
              </div>
            </div>

            <div className="oi-legend" aria-label="按检查状态筛选">
              {statuses.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  aria-pressed={status === item.id}
                  onClick={() => selectStatus(item.id)}
                >
                  <span>
                    <i className={`oi-dot is-${item.id}`} aria-hidden="true" />
                    {item.label}
                  </span>
                  <strong>{counts[item.id]}</strong>
                </button>
              ))}
            </div>
          </div>
        </section>

        {/* 卡片 2：三维雷达与分类条 */}
        <section className="oi-panel oi-categories" aria-labelledby="oi-categories-title">
          <header className="oi-panel-heading">
            <div>
              <h3 id="oi-categories-title">三维健康度</h3>
              <p>文档 · 协作 · 工程</p>
            </div>
          </header>

          <div
            className="oi-radar-wrap"
            aria-label={`三维健康度通过率：${radarData
              .map((d) => `${d.category}${d.passRate}%`)
              .join('，')}`}
          >
            <ResponsiveContainer width="100%" height="100%" minWidth={0}>
              <RadarChart data={radarData} cx="50%" cy="54%" outerRadius="70%">
                <PolarGrid stroke="var(--line)" />
                <PolarAngleAxis
                  dataKey="category"
                  tick={{ fill: 'var(--ink)', fontSize: 11.5, fontWeight: 600 }}
                />
                <PolarRadiusAxis domain={[0, 100]} tick={false} axisLine={false} />
                <Tooltip
                  content={({ active, payload }) => {
                    const item = payload?.[0]?.payload as RadarDimensionPoint | undefined;
                    return active && item ? (
                      <div className="oi-tooltip" role="status">
                        <strong>{item.category}维度</strong>
                        <b>
                          通过 {item.pass} / {item.total} 项（{item.passRate}%）
                        </b>
                      </div>
                    ) : null;
                  }}
                />
                <Radar
                  name="已核实覆盖"
                  dataKey="knownRate"
                  stroke="var(--accent-border)"
                  strokeWidth={1.2}
                  strokeDasharray="3 3"
                  fill="var(--accent-tint)"
                  fillOpacity={0.35}
                  isAnimationActive={false}
                />
                <Radar
                  name="通过率"
                  dataKey="passRate"
                  stroke="var(--accent)"
                  strokeWidth={2.3}
                  fill="var(--accent)"
                  fillOpacity={0.26}
                  dot={{ r: 3.5, fill: 'var(--accent)', strokeWidth: 0 }}
                  isAnimationActive={false}
                />
              </RadarChart>
            </ResponsiveContainer>
          </div>

          <div className="oi-category-chart">
            {categories.map((item) => {
              const catChecks = report.checks.filter((check) => check.category === item);
              const catPass = catChecks.filter((check) => check.status === 'pass').length;
              const catRate = catChecks.length
                ? Math.round((catPass / catChecks.length) * 100)
                : 0;

              return (
                <div
                  className={`oi-category-row${
                    category && category !== item ? ' is-muted' : ''
                  }`}
                  key={item}
                >
                  <div className="oi-category-label">
                    <button
                      type="button"
                      aria-pressed={category === item}
                      onClick={() =>
                        setCategory((previous) => (previous === item ? null : item))
                      }
                    >
                      {item}
                    </button>
                    <span className="oi-cat-meta">{catRate}%</span>
                  </div>

                  <div className="oi-category-track">
                    {catChecks.length > 0 ? (
                      <div className="oi-category-bar">
                        {statuses.map((state) => {
                          const count = catChecks.filter(
                            (check) => check.status === state.id,
                          ).length;
                          return count ? (
                            <button
                              className={`oi-segment is-${state.id}${
                                status && status !== state.id ? ' is-muted' : ''
                              }`}
                              type="button"
                              key={state.id}
                              style={{ flexGrow: count }}
                              aria-label={`${item}，${state.label} ${count} 项`}
                              aria-pressed={category === item && status === state.id}
                              onClick={() => {
                                if (category === item && status === state.id) {
                                  setCategory(null);
                                  setStatus(null);
                                } else {
                                  setCategory(item);
                                  setStatus(state.id);
                                }
                              }}
                            >
                              <span>{count}</span>
                            </button>
                          ) : null;
                        })}
                      </div>
                    ) : (
                      <span className="oi-no-category">无检查项</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* 卡片 3：历史演进面积曲线 */}
        <HistoryCard points={history} />
      </div>

      {/* 点击图表色块后展开的清爽过滤结果栏 */}
      {hasFilter && (
        <div className="oi-filter-drawer" role="region" aria-label="图表筛选结果">
          <div className="oi-filter-drawer-head">
            <span>
              <strong>
                {category || '全部维度'} · {status ? statusLabel(status) : '全部状态'}
              </strong>
              <small>匹配 {visible.length} 项</small>
            </span>
            <button
              type="button"
              className="oi-clear-btn"
              onClick={() => {
                setStatus(null);
                setCategory(null);
              }}
            >
              <RotateCcw size={13} aria-hidden="true" />
              重置筛选
            </button>
          </div>

          {filteredPreview.length > 0 ? (
            <div className="oi-filtered-grid">
              {filteredPreview.map((check) => (
                <Link
                  className="oi-filtered-card"
                  key={check.id}
                  href={reportHref(report.runId, category, status, check.id)}
                >
                  <span className={`oi-action-icon is-${check.status}`}>
                    {check.status === 'pass' ? (
                      <Check size={14} />
                    ) : check.status === 'unknown' ? (
                      <CircleHelp size={14} />
                    ) : (
                      <FileText size={14} />
                    )}
                  </span>
                  <div className="oi-filtered-copy">
                    <h4>{check.title}</h4>
                    <p>{check.summary}</p>
                  </div>
                  <ArrowUpRight size={14} />
                </Link>
              ))}
            </div>
          ) : (
            <p className="oi-filtered-empty">当前筛选条件下没有检查项。</p>
          )}
        </div>
      )}
    </section>
  );
}
