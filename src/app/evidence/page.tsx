import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowRight, ChevronDown, Download, ExternalLink } from 'lucide-react';
import { BrandMark } from '@/shared/components/brand-mark';
import { DesktopNavigationButtons } from '@/shared/components/desktop-chrome-bridge';
import { ThemePicker } from '@/shared/components/theme-picker';
import {
  benchmarkIndex,
  evidenceCases,
  frameworkLabels,
  replayBenchmarkCase,
  replayEvidence,
} from '@/features/evidence/cases';
import './evidence.css';

export const metadata: Metadata = {
  title: '补丁验证案例与跨生态基准 · RepoCare',
  description: '离线复核 python-dotenv #256 三态反例、12 仓 Python/Node 双版同测试对照基准与 40 仓多语言治理基线。',
};

function Result({ values }: { values: string[] }) {
  if (!values.length) return <span>无记录</span>;
  return (
    <>
      {[...new Set(values)].map(value => (
        <span className="ev-result" key={value} data-result={value}>
          {value} {values.filter(entry => entry === value).length}/{values.length}
        </span>
      ))}
    </>
  );
}

export default function EvidencePage() {
  const { record } = evidenceCases[0];
  const { totals, governanceCohort, cases: benchCases } = benchmarkIndex;

  return (
    <div className="ev-page">
      <a className="skip-link" href="#case-content">跳到案例</a>
      <header className="ev-bar">
        <div className="ev-bar-left">
          <DesktopNavigationButtons showLabel fallbackHref="/chat" />
          <Link href="/" className="ev-brand" aria-label="RepoCare 首页">
            <BrandMark size={28} />RepoCare
          </Link>
        </div>
        <nav aria-label="案例导航" style={{ display: 'inline-flex', alignItems: 'center', gap: '12px' }}>
          <ThemePicker />
          <Link href="/docs/maintenance">验证说明</Link>
          <Link href="/workspace" prefetch={false}>进入工作台 <ArrowRight size={15} /></Link>
        </nav>
      </header>

      <main id="case-content" className="ev-main">
        <header className="ev-intro">
          <p className="ev-kicker">补丁验证案例与离线复核基准</p>
          <h1>目标测试通过，为什么还不能交付？</h1>
          <p>
            重新加载配置时，变量插值应当采用文件里的新值。首版 AI 补丁修好了这条路径，却改变了关闭覆盖时的行为。把同一组测试交给原版和候选，差异才显现出来。
          </p>
          <div className="ev-meta">
            <span>历史执行 · <time>{record.date}</time></span>
            <span>{record.ref} · <code>{record.context.baseSha.slice(0, 12)}</code></span>
            <a href={record.issue} rel="noopener noreferrer" target="_blank">上游 Issue <ExternalLink size={13} /></a>
          </div>
          <nav className="ev-jump" aria-label="本页章节">
            <a href="#ev-compare"><span className="ev-num">01</span> 单案三态反例</a>
            <a href="#ev-benchmark"><span className="ev-num">02</span> 跨生态 12 仓对照基准</a>
            <a href="#ev-governance"><span className="ev-num">03</span> 40 仓多语言治理基线</a>
            <a href="#ev-cli"><span className="ev-num">04</span> 离线 CLI 复核</a>
          </nav>
        </header>

        <section id="ev-compare" aria-labelledby="ev-compare-heading">
          <h2 id="ev-compare-heading">01 · 单案三态反例（python-dotenv #256）</h2>
          <p className="ev-note">
            以下是同一个 Issue 的三份历史记录，不是三项成功案例。页面用当前纯函数判定器读取归档实时重算，不调用模型、不启动容器，也不修改仓库。
          </p>
          {evidenceCases.map(({ id, label, record: run }, index) => {
            const result = replayEvidence(run);
            return (
              <details className="ev-case" name="case-runs" key={id} open={index === 0}>
                <summary>
                  <span className="ev-num">0{index + 1}</span>
                  <span className="ev-label">{label}</span>
                  <strong data-tone={result.tone}>{result.title}</strong>
                  <ChevronDown size={17} aria-hidden="true" />
                </summary>
                <div className="ev-body">
                  <p>{result.reason}</p>
                  <div className="ev-table-wrap" role="region" aria-label={label + '的双版结果'} tabIndex={0}>
                    <table>
                      <caption>每格为该结果的次数 / 此版本记录的尝试次数</caption>
                      <thead>
                        <tr>
                          <th scope="col">核对行为</th>
                          <th scope="col">原版</th>
                          <th scope="col">候选</th>
                        </tr>
                      </thead>
                      <tbody>
                        {result.rows.map(row => (
                          <tr key={row.command}>
                            <th scope="row"><small>{row.kind}</small>{row.label}</th>
                            <td><Result values={row.baseline} /></td>
                            <td><Result values={row.candidate} /></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="ev-receipt">
                    <a href={'/evidence/dotenv-' + id + '.json'} download>下载本组判定输入（JSON）</a>
                    <span>原记录 SHA-256 <code>{run.sourceSha256.slice(0, 12)}…</code></span>
                  </div>
                </div>
              </details>
            );
          })}
        </section>

        <section id="ev-benchmark" className="ev-section" aria-labelledby="ev-benchmark-heading">
          <div className="ev-section-head">
            <h2 id="ev-benchmark-heading">02 · 跨生态 12 仓双版同测试对照基准</h2>
            <a className="ev-download" href="/evidence/benchmark-index.json" download>
              <Download size={14} aria-hidden="true" /> 下载完整基准索引（JSON）
            </a>
          </div>
          <p className="ev-note">{benchmarkIndex.scopeNote}</p>

          <div className="ev-stats" role="list" aria-label="双版对照基准统计">
            <div className="ev-stat-card" role="listitem">
              <span className="ev-stat-value">{totals.cases} 组</span>
              <span className="ev-stat-label">跨生态对照场景</span>
              <small>Python {totals.pythonCases} · Node.js/TS {totals.nodeCases}</small>
            </div>
            <div className="ev-stat-card" role="listitem">
              <span className="ev-stat-value">{totals.totalPairedAttempts} 次</span>
              <span className="ev-stat-label">配对执行尝试</span>
              <small>每版连续 3 轮 · 同环境指纹核验</small>
            </div>
            <div className="ev-stat-card" role="listitem" data-tone="success">
              <span className="ev-stat-value">{totals.verifiedPass} 组</span>
              <span className="ev-stat-label">所列目标与正常行为通过</span>
              <small>pytest / unittest / node / tsx</small>
            </div>
            <div className="ev-stat-card" role="listitem" data-tone="danger">
              <span className="ev-stat-value">{totals.regressionsCaught + totals.stillFailing} 组</span>
              <span className="ev-stat-label">风险候选被判定器拦截</span>
              <small>引入回归 {totals.regressionsCaught} · 改动仍失败 {totals.stillFailing}</small>
            </div>
          </div>

          <div className="ev-bench-list">
            {benchCases.map((item, index) => {
              const result = replayBenchmarkCase(item);
              const num = String(index + 1).padStart(2, '0');
              return (
                <details className="ev-bench-item" name="benchmark-runs" key={item.id} open={index === 3}>
                  <summary>
                    <span className="ev-num">{num}</span>
                    <div className="ev-bench-main">
                      <div className="ev-bench-repo">
                        <strong>{item.repository}</strong>
                        <span className="ev-tag">{frameworkLabels[item.framework]}</span>
                        <span className="ev-ref">{item.ref}</span>
                      </div>
                      <span className="ev-bench-title">{item.issueTitle}</span>
                    </div>
                    <strong className="ev-bench-verdict" data-tone={result.tone}>{result.title}</strong>
                    <ChevronDown size={17} aria-hidden="true" />
                  </summary>
                  <div className="ev-bench-body">
                    <p>{result.reason}</p>
                    <div className="ev-meta ev-bench-meta">
                      <span>基准 <code>{item.context.baseSha.slice(0, 12)}</code></span>
                      <span>{item.provenance === 'archived-docker-run' ? '历史隔离容器归档' : '本地最小复现夹具实跑'}</span>
                      <span>
                        {item.metrics.baselineDurationMs > 0
                          ? `3 轮总耗时：原版 ${item.metrics.baselineDurationMs}ms / 候选 ${item.metrics.patchedDurationMs}ms`
                          : '历史归档未记录单步耗时'}
                      </span>
                      <a href={item.issueUrl} rel="noopener noreferrer" target="_blank">
                        参考链接 <ExternalLink size={12} />
                      </a>
                    </div>

                    <div className="ev-table-wrap" role="region" aria-label={item.repository + ' 的双版结果'} tabIndex={0}>
                      <table>
                        <thead>
                          <tr>
                            <th scope="col">核对行为与执行命令</th>
                            <th scope="col">原版</th>
                            <th scope="col">候选</th>
                          </tr>
                        </thead>
                        <tbody>
                          {result.rows.map(row => (
                            <tr key={row.command}>
                              <th scope="row">
                                <small>{row.kind} · <code>{row.command}</code></small>
                                {row.label}
                              </th>
                              <td><Result values={row.baseline} /></td>
                              <td><Result values={row.candidate} /></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>

                    <div className="ev-code-stack">
                      <details className="ev-code-panel">
                        <summary>
                          查看候选生产补丁差异（{item.metrics.changedFiles} 个文件，{item.metrics.diffLines} 行变更）
                        </summary>
                        <pre className="ev-code" tabIndex={0}><code>{item.patchDiff}</code></pre>
                      </details>
                      <details className="ev-code-panel">
                        <summary>
                          查看两版共享测试代码（{item.context.sharedTestPaths.join(', ')}）
                        </summary>
                        <pre className="ev-code" tabIndex={0}><code>{item.sharedTestCode}</code></pre>
                      </details>
                    </div>

                    <div className="ev-receipt">
                      <span>归档来源 <code>{item.sourceIndex}</code></span>
                      <span>输入指纹 <code>{item.sourceSha256.slice(0, 12)}…</code></span>
                    </div>
                  </div>
                </details>
              );
            })}
          </div>
        </section>

        <section id="ev-governance" className="ev-section" aria-labelledby="ev-gov-heading">
          <h2 id="ev-gov-heading">03 · 40 仓多语言开源治理体检与草稿复检基线</h2>
          <p className="ev-note">
            该基线独立统计静态治理规则与协作模板起草能力，不与代码缺陷修复率混算。覆盖 Python、JavaScript、Go、Rust 各 10 个固定版本公开仓库，共检查 {governanceCohort.totalChecks} 项规则，独立重跑一致性为 <strong>{governanceCohort.repeatConsistency}</strong>；对 28 个仓库起草的 {governanceCohort.draftedFiles} 份协作模板经本地复检 <strong>{governanceCohort.draftReauditPassed}/{governanceCohort.draftedFiles}</strong> 识别通过。
          </p>

          <div className="ev-table-wrap" role="region" aria-labelledby="ev-gov-heading" tabIndex={0}>
            <table className="ev-gov-table">
              <thead>
                <tr>
                  <th scope="col">治理检查项</th>
                  <th scope="col">分布（40 仓）</th>
                  <th scope="col">已检出</th>
                  <th scope="col">待完善</th>
                  <th scope="col">未判定</th>
                </tr>
              </thead>
              <tbody>
                {governanceCohort.categories.map(cat => (
                  <tr key={cat.label}>
                    <th scope="row">{cat.label}</th>
                    <td>
                      <div className="ev-bar-track" aria-hidden="true">
                        <span className="ev-bar-pass" style={{ width: `${(cat.detected / cat.total) * 100}%` }} />
                        <span className="ev-bar-warn" style={{ width: `${(cat.needsAttention / cat.total) * 100}%` }} />
                        <span className="ev-bar-unk" style={{ width: `${(cat.undetermined / cat.total) * 100}%` }} />
                      </div>
                    </td>
                    <td className="ev-num-cell" data-tone="success">{cat.detected}</td>
                    <td className="ev-num-cell" data-tone="warn">{cat.needsAttention}</td>
                    <td className="ev-num-cell">{cat.undetermined}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <aside id="ev-cli" className="ev-scope">
          <h2>04 · 可核验的边界与离线 CLI 复核</h2>
          <p>
            本页记录仅支持所列固定版本、最小复现夹具与测试命令，不能证明补丁已被上游合并，也不代表通用自动修复率。任何外部维护者无需配置数据库、Docker 或模型密钥，均可在本地或 GitHub Actions 中独立复核：
          </p>
          <pre className="ev-code ev-cli-box" tabIndex={0}>
            <code>{`# 1. 运行工作台纯函数判定器与基准完整性回归测试
npm run verify:evidence

# 2. 使用零数据库轻量 CLI 复核基准索引或对单个回执执行严格放行门禁
npm run repocare -- verify public/evidence/benchmark-index.json
npm run repocare -- verify public/evidence/dotenv-first.json --strict-pass

# 3. 对任意本地仓库执行 8 项开源治理静态体检
npm run repocare -- audit .`}</code>
          </pre>
          <p>
            <a href={record.sourceIndex} download>下载公开基准索引 JSON</a>
            <span>详见项目内 <code>docs/examples/github-actions/repocare-verify.yml</code> 外部 CI 复用模板。</span>
          </p>
        </aside>
      </main>
    </div>
  );
}
