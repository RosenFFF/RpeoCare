import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import type {
  LocalPreReviewCategory,
  LocalPreReviewFinding,
  LocalPreReviewReport,
  LocalRegressionDiagnosis,
  LocalTestDraftInput,
  LocalTestDraftResult,
} from '../../contracts/local-dev';
import { selectedConnection } from '../models/run-config';
import { computeDiffBlastRadius } from '../studio/analyzers';
import { assistant } from '../workbench/assistant';
import { getActiveBridgeTask } from './bridge-service';
import { inspectLocalContributionContract } from './contribution-contract';
import {
  currentHead,
  inspectLocalWorkingTree,
  listSafeWorkingTreeFiles,
  locateFile,
  openRepository,
  probeLocalGitDirectory,
  safePath,
  workingText,
} from './git-tree';
import { getLocalVerificationById } from './paired-verification';

type RepositoryHandle = ReturnType<typeof openRepository>;
const unbornHead = '0'.repeat(40);
const maxFileBytes = 120 * 1024;

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function readHeadFile(repo: RepositoryHandle, relPath: string): string | null {
  try {
    if (currentHead(repo) === unbornHead) return null;
    const bytes = repo.git(['show', '--no-ext-diff', '--no-textconv', `HEAD:${relPath}`], 1);
    if (!bytes.length || bytes.includes(0) || !isUtf8(bytes)) return null;
    return bytes.toString('utf8');
  } catch {
    return null;
  }
}

function isTestFilePath(path: string): boolean {
  return /(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:\.test\.|\.spec\.|(?:^|\/)test_[^/]+\.py$|_test\.py$|_test\.go$)/i.test(path);
}

function isBusinessSourcePath(path: string): boolean {
  if (isTestFilePath(path)) return false;
  if (/\.d\.ts$/i.test(path)) return false;
  return /\.(?:[cm]?[jt]sx?|py|go|rs)$/i.test(path);
}

function fileStem(path: string): string {
  return basename(path)
    .replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/i, '')
    .replace(/\.[cm]?[jt]sx?$/i, '')
    .replace(/^test_/i, '')
    .replace(/_test\.(?:py|go)$/i, '')
    .replace(/\.(?:py|go|rs)$/i, '')
    .toLowerCase();
}

interface ExportSymbol {
  name: string;
  kind: string;
  params?: number;
  line: number;
}

/** 轻量级跨语言公开导出符号提取（支持 TS/JS、Python、Go、Rust） */
function extractPublicExports(path: string, content: string): Map<string, ExportSymbol> {
  const symbols = new Map<string, ExportSymbol>();
  const lines = content.split(/\r?\n/);

  const countParams = (raw: string): number => {
    const cleaned = raw.trim();
    if (!cleaned) return 0;
    let depth = 0;
    let count = 1;
    for (const ch of cleaned) {
      if (ch === '(' || ch === '<' || ch === '[' || ch === '{') depth += 1;
      else if (ch === ')' || ch === '>' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === ',' && depth === 0) count += 1;
    }
    return count;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;

    if (/\.[cm]?[jt]sx?$/i.test(path)) {
      const fnMatch = /^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\(([^)]*)\)/.exec(line);
      if (fnMatch) {
        symbols.set(fnMatch[1], { name: fnMatch[1], kind: 'function', params: countParams(fnMatch[2]), line: lineNo });
        continue;
      }
      const declMatch = /^\s*export\s+(?:declare\s+)?(const|let|var|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(line);
      if (declMatch) {
        symbols.set(declMatch[2], { name: declMatch[2], kind: declMatch[1], line: lineNo });
      }
    } else if (/\.py$/i.test(path)) {
      const pyMatch = /^(?:async\s+)?(def|class)\s+([A-Za-z][A-Za-z0-9_]*)\s*(?:\(([^)]*)\))?/.exec(line);
      if (pyMatch && !pyMatch[2].startsWith('_')) {
        symbols.set(pyMatch[2], {
          name: pyMatch[2],
          kind: pyMatch[1],
          ...(pyMatch[1] === 'def' ? { params: countParams(pyMatch[3] ?? '') } : {}),
          line: lineNo,
        });
      }
    } else if (/\.go$/i.test(path)) {
      const goFn = /^func\s+([A-Z][A-Za-z0-9_]*)\s*\(([^)]*)\)/.exec(line);
      if (goFn) {
        symbols.set(goFn[1], { name: goFn[1], kind: 'func', params: countParams(goFn[2]), line: lineNo });
        continue;
      }
      const goType = /^type\s+([A-Z][A-Za-z0-9_]*)\b/.exec(line);
      if (goType) {
        symbols.set(goType[1], { name: goType[1], kind: 'type', line: lineNo });
      }
    } else if (/\.rs$/i.test(path)) {
      const rsFn = /^\s*pub(?:\(crate\))?\s+(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\(([^)]*)\)/.exec(line);
      if (rsFn) {
        symbols.set(rsFn[1], { name: rsFn[1], kind: 'fn', params: countParams(rsFn[2]), line: lineNo });
        continue;
      }
      const rsType = /^\s*pub(?:\(crate\))?\s+(struct|enum|trait|type)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
      if (rsType) {
        symbols.set(rsType[2], { name: rsType[2], kind: rsType[1], line: lineNo });
      }
    }
  }

  return symbols;
}

function makeFindingId(category: LocalPreReviewCategory, path: string, key: string): string {
  return createHash('sha256').update(`${category}:${path}:${key}`).digest('hex').slice(0, 12);
}

function tryParseJsonArray<T>(raw: string): T[] {
  const cleaned = raw.replace(/^```(?:json)?\r?\n/i, '').replace(/\r?\n```\s*$/, '').trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function tryParseJsonObject<T>(raw: string): T | null {
  const cleaned = raw.replace(/^```(?:json)?\r?\n/i, '').replace(/\r?\n```\s*$/, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

/**
 * 模拟上游开源项目维护者对当前本地未提交工作树执行 Pre-Review：
 * - 确定性静态检查：Scope Creep 偏离 Issue、Breaking Export 破坏公开导出签名、Missing Test 缺失同步测试、社区准入规范；
 * - 若已配置模型，则叠加 AI 维护者审阅建议（严格校验路径真实性，绝不篡改客观验证通过态）。
 */
export async function runLocalMaintainerPreReview(
  owner: string,
  rootPath: string,
  input?: { paths?: string[] },
  signal?: AbortSignal,
): Promise<LocalPreReviewReport> {
  const probed = probeLocalGitDirectory(rootPath, { allowSubdirectory: false });
  const repo = openRepository(probed.rootPath);
  const tree = inspectLocalWorkingTree({ ...probed, updatedAt: new Date().toISOString() }, { repo });

  if (tree.clean || tree.files.length === 0) {
    return {
      inspectedAt: new Date().toISOString(),
      headSha: probed.headSha,
      engineMode: 'static-only',
      summary: '当前工作树干净无未提交改动，无需执行维护者预审。',
      blockerCount: 0,
      warningCount: 0,
      suggestionCount: 0,
      missingTestPaths: [],
      findings: [],
    };
  }

  const requestedSet = input?.paths?.length ? new Set(input.paths.map(safePath)) : null;
  const targetFiles = requestedSet
    ? tree.files.filter(f => requestedSet.has(f.path))
    : tree.files;
  const targetPaths = targetFiles.map(f => f.path);

  const studioFiles = listSafeWorkingTreeFiles(probed.rootPath, { maxFiles: 160, maxBytes: 96 * 1024 });
  const blastRadius = computeDiffBlastRadius(studioFiles, targetPaths);
  const contract = inspectLocalContributionContract(probed.rootPath, {
    changedPaths: targetPaths,
    impactedPaths: [...blastRadius.directDependents, ...blastRadius.transitiveDependents],
    repository: repo,
  });
  const activeBridge = getActiveBridgeTask(owner);

  const findings: LocalPreReviewFinding[] = [];
  const missingTestPaths: string[] = [];

  // 1. Breaking Export 破坏公开导出签名检测
  for (const file of targetFiles) {
    if (!isBusinessSourcePath(file.path) || file.kind === 'untracked' || file.kind === 'added') continue;
    const before = readHeadFile(repo, file.previousPath ?? file.path);
    if (!before) continue;
    const beforeExports = extractPublicExports(file.previousPath ?? file.path, before);
    if (!beforeExports.size) continue;

    if (file.kind === 'deleted') {
      const names = [...beforeExports.keys()].slice(0, 5);
      findings.push({
        id: makeFindingId('breaking-export', file.path, 'deleted-file'),
        severity: 'blocker',
        category: 'breaking-export',
        path: file.path,
        title: `删除了含公开导出的模块（${names.join(', ')}）`,
        detail: `删除该文件将移除 ${beforeExports.size} 个原有公开符号，可能破坏下游调用方或公开 API 兼容性。`,
        suggestion: '确认是否确需移除该模块；若是破坏性变更请在 PR 描述中明确标注 BREAKING CHANGE 并提供迁移指引。',
        source: 'static-analyzer',
      });
      continue;
    }

    const located = locateFile(probed.rootPath, file.path);
    if (!located || !located.stat.isFile() || located.stat.size > maxFileBytes) continue;
    let after: string;
    try {
      after = workingText(located, maxFileBytes);
    } catch {
      continue;
    }
    const afterExports = extractPublicExports(file.path, after);

    for (const [name, oldSym] of beforeExports.entries()) {
      const nextSym = afterExports.get(name);
      if (!nextSym) {
        findings.push({
          id: makeFindingId('breaking-export', file.path, `removed:${name}`),
          severity: 'blocker',
          category: 'breaking-export',
          path: file.path,
          line: oldSym.line,
          title: `移除了既有公开导出 \`${name}\``,
          detail: `相对 HEAD，\`${file.path}\` 移除了原有的公开 ${oldSym.kind} \`${name}\`，上游维护者通常会将其视为破坏性 API 变更。`,
          suggestion: `如非有意删除，请保留 \`${name}\` 的兼容重导出；若确需移除，请在提交说明与 PR 描述中注明 BREAKING CHANGE。`,
          source: 'static-analyzer',
        });
      } else if (
        oldSym.params !== undefined &&
        nextSym.params !== undefined &&
        nextSym.params > oldSym.params
      ) {
        findings.push({
          id: makeFindingId('breaking-export', file.path, `arity:${name}`),
          severity: 'warning',
          category: 'breaking-export',
          path: file.path,
          line: nextSym.line,
          title: `公开函数 \`${name}\` 参数数量增加（${oldSym.params} → ${nextSym.params}）`,
          detail: `在 \`${file.path}\` 第 ${nextSym.line} 行，公开函数 \`${name}\` 的形参数量较 HEAD 增加，若新增参数非可选可能破坏既有调用点。`,
          suggestion: '请确认新增参数带有默认值或采用可选选项对象，并补充兼容调用测试。',
          source: 'static-analyzer',
        });
      }
    }
  }

  // 2. Missing Test 缺失同步测试检测
  const changedTestFiles = targetPaths.filter(isTestFilePath);
  const changedTestStems = new Set(changedTestFiles.map(fileStem));
  const recommendedTestSet = new Set(blastRadius.recommendedTestFiles);
  for (const file of targetFiles) {
    if (file.kind === 'deleted' || !isBusinessSourcePath(file.path)) continue;
    const stem = fileStem(file.path);
    const hasMatchedTestChange =
      changedTestStems.has(stem) ||
      changedTestFiles.some(tf => recommendedTestSet.has(tf) || tf.toLowerCase().includes(stem));
    if (!hasMatchedTestChange) {
      missingTestPaths.push(file.path);
      findings.push({
        id: makeFindingId('missing-test', file.path, 'no-test'),
        severity: 'warning',
        category: 'missing-test',
        path: file.path,
        title: `变更了源码 \`${basename(file.path)}\` 但未见同步测试改动`,
        detail: `本次工作树修改了业务逻辑文件 \`${file.path}\`，但未包含对应的单元测试或回归测试更新，开源维护者审阅 PR 时常会要求补充验证用例。`,
        suggestion: '点击右侧「起草最小单测」生成测试骨架，写入工作树后执行双版同测试对照验证。',
        source: 'static-analyzer',
      });
    }
  }

  // 3. Scope Creep 偏离当前挂起 Issue 检测
  if (activeBridge?.status === 'active' && activeBridge.relatedPaths.length > 0) {
    const scopeAnchor = new Set<string>([
      ...activeBridge.relatedPaths,
      ...blastRadius.directDependents,
      ...blastRadius.downstreamDependencies,
      ...blastRadius.recommendedTestFiles,
    ]);
    const anchorStems = new Set([...scopeAnchor].map(fileStem));
    for (const file of targetFiles) {
      if (isTestFilePath(file.path) || /\.md$/i.test(file.path)) continue;
      if (scopeAnchor.has(file.path)) continue;
      if (anchorStems.has(fileStem(file.path))) continue;
      findings.push({
        id: makeFindingId('scope-creep', file.path, String(activeBridge.issueNumber ?? '')),
        severity: 'warning',
        category: 'scope-creep',
        path: file.path,
        title: `疑似超出 Issue #${activeBridge.externalIssueIdent || activeBridge.issueNumber} 范围（Scope Creep）`,
        detail: `\`${file.path}\` 不在当前挂起 Issue 的关联路径及直接依赖连通图中，混入无关改动会显著增加上游维护者 Review 负担。`,
        suggestion: '建议使用「智能拆分原子提交」将该文件剥离为独立 Commit 或单独 PR。',
        source: 'static-analyzer',
      });
    }
  }

  // 4. 开源社区准入规范核对（DCO / License / 跨层逆向依赖）
  if (contract.dcoRequired) {
    findings.push({
      id: makeFindingId('convention', contract.dcoSource || 'CONTRIBUTING.md', 'dco'),
      severity: 'suggestion',
      category: 'convention',
      path: contract.dcoSource || 'CONTRIBUTING.md',
      title: '本仓库要求提交附带 DCO 签章（Signed-off-by）',
      detail: `在 ${contract.dcoSource || 'CONTRIBUTING.md'} 中检测到 DCO 贡献者声明要求，缺少 Signed-off-by 脚注会导致上游 CI 的 DCO 检查失败。`,
      suggestion: '提交前请在下方「双轨交付舱」勾选「附带 DCO 签章（Signed-off-by）」。',
      source: 'static-analyzer',
    });
  }
  if (contract.licenseCheck.status === 'blocker' || contract.licenseCheck.status === 'needs_attention') {
    findings.push({
      id: makeFindingId('convention', 'package.json', 'license'),
      severity: contract.licenseCheck.status === 'blocker' ? 'blocker' : 'warning',
      category: 'convention',
      path: 'package.json',
      title: '新增依赖开源许可证兼容性预警',
      detail: contract.licenseCheck.summary,
      suggestion: '请更换兼容许可证依赖，或在提交 PR 前与上游维护者确认合规边界。',
      source: 'static-analyzer',
    });
  }
  if (blastRadius.reverseEdgesTouched.length > 0) {
    const edge = blastRadius.reverseEdgesTouched[0];
    findings.push({
      id: makeFindingId('risk', edge.from, `reverse:${edge.to}`),
      severity: 'warning',
      category: 'risk',
      path: edge.from,
      title: `触及跨层逆向依赖边（${edge.from} → ${edge.to}）`,
      detail: `本次改动涉及架构逆向引用，容易引发循环依赖或模块边界退化。`,
      suggestion: '请复核模块分层边界，优先将共享类型抽取至 contracts/shared 层。',
      source: 'static-analyzer',
    });
  }

  // 5. 若配置了 AI 模型，叠加维护者级深度代码审阅建议
  let engineMode: LocalPreReviewReport['engineMode'] = 'static-only';
  let modelLabel: string | undefined;
  const connection = selectedConnection(owner);
  if (connection) {
    try {
      const timeoutSignal = AbortSignal.timeout(18_000);
      const mergedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const instruction = [
        '你是一名严格而友善的开源项目上游维护者，请基于提供的本地 Git Diff 给出最多 4 条最有价值的 Pre-Review 审阅意见。',
        '请只返回 JSON 数组，每项包含字段：severity("blocker"|"warning"|"suggestion"), category("scope-creep"|"breaking-export"|"missing-test"|"convention"|"risk"), path(必须严格取自 files 列表中的真实路径), line(可选正整数), title(不超过40字中文), detail(简洁中文说明), suggestion(可执行中文建议)。',
        '不要编造未在 diff 中出现的文件，不要输出 JSON 以外的文字。',
      ].join(' ');
      const raw = await assistant(
        owner,
        'local-maintainer-pre-review',
        instruction,
        {
          files: targetFiles.map(f => ({ path: f.path, kind: f.kind, additions: f.additions, deletions: f.deletions })),
          diffExcerpt: tree.diffPreview.slice(0, 7000),
          issueTitle: activeBridge?.issueTitle,
          blastRadiusSummary: {
            riskLevel: blastRadius.riskLevel,
            directDependents: blastRadius.directDependents.slice(0, 8),
          },
        },
        [],
        mergedSignal,
      );
      const parsed = tryParseJsonArray<{
        severity?: string;
        category?: string;
        path?: string;
        line?: number;
        title?: string;
        detail?: string;
        suggestion?: string;
      }>(raw);
      const validPaths = new Set(targetPaths);
      const validCategories = new Set<LocalPreReviewCategory>(['scope-creep', 'breaking-export', 'missing-test', 'convention', 'risk']);
      let addedAiCount = 0;
      for (const item of parsed.slice(0, 4)) {
        if (!item?.path || !validPaths.has(item.path) || !item.title?.trim() || !item.detail?.trim()) continue;
        const severity: LocalPreReviewFinding['severity'] =
          item.severity === 'blocker' || item.severity === 'warning' || item.severity === 'suggestion'
            ? item.severity
            : 'suggestion';
        const category: LocalPreReviewCategory = validCategories.has(item.category as LocalPreReviewCategory)
          ? (item.category as LocalPreReviewCategory)
          : 'risk';
        findings.push({
          id: makeFindingId(category, item.path, `ai:${item.title}`),
          severity,
          category,
          path: item.path,
          ...(typeof item.line === 'number' && item.line >= 1 ? { line: Math.trunc(item.line) } : {}),
          title: item.title.trim().slice(0, 60),
          detail: item.detail.trim().slice(0, 300),
          suggestion: (item.suggestion?.trim() || '请结合上下文核对改动合理性。').slice(0, 260),
          source: 'ai-model',
        });
        addedAiCount += 1;
      }
      if (addedAiCount > 0) {
        engineMode = 'ai-model';
        modelLabel = connection.modelId;
      }
    } catch {
      // 模型不可达时无缝保留静态确定性预审结果
    }
  }

  const blockerCount = findings.filter(f => f.severity === 'blocker').length;
  const warningCount = findings.filter(f => f.severity === 'warning').length;
  const suggestionCount = findings.filter(f => f.severity === 'suggestion').length;
  const summary =
    findings.length === 0
      ? `已完成 ${targetFiles.length} 个变更文件的维护者预审，未发现破坏性导出、范围偏离或缺失测试问题。`
      : `已完成 ${targetFiles.length} 个变更文件的维护者预审：${blockerCount} 项阻断级问题、${warningCount} 项警告、${suggestionCount} 项建议。`;

  return {
    inspectedAt: new Date().toISOString(),
    headSha: probed.headSha,
    engineMode,
    ...(modelLabel ? { modelLabel } : {}),
    summary,
    blockerCount,
    warningCount,
    suggestionCount,
    missingTestPaths,
    findings,
  };
}

function extractFailureLines(log: string): string[] {
  const lines = log.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const interesting = lines.filter(line =>
    /(?:AssertionError|TypeError|ReferenceError|RangeError|SyntaxError|Expected|Received|Actual|FAIL\b|FAILED|panic:|Error:|assert\b|not ok\s+\d+|✘|✗)/i.test(line),
  );
  return [...new Set(interesting)].slice(0, 8);
}

function extractStackLocations(log: string, candidatePaths: string[]): Array<{ path: string; line?: number }> {
  const matches: Array<{ path: string; line?: number }> = [];
  const seen = new Set<string>();
  const normalizedSet = new Map(candidatePaths.map(p => [p.replace(/\\/g, '/'), p]));

  const locPattern = /([A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|py|go|rs))(?::(\d+))?/g;
  let m: RegExpExecArray | null;
  while ((m = locPattern.exec(log))) {
    const rawPath = m[1].replace(/^\.\//, '');
    const line = m[2] ? Number(m[2]) : undefined;
    for (const [norm, original] of normalizedSet.entries()) {
      if (norm === rawPath || norm.endsWith(`/${rawPath}`)) {
        const key = `${original}:${line ?? ''}`;
        if (!seen.has(key)) {
          seen.add(key);
          matches.push({ path: original, ...(line ? { line } : {}) });
        }
      }
    }
  }
  return matches.slice(0, 6);
}

/**
 * 针对双版同测试对照失败或回归记录，对比 HEAD 基线与候选版输出日志 + Diff + 爆炸半径生成根因诊断。
 */
export async function diagnoseLocalRegression(
  owner: string,
  rootPath: string,
  verificationId: string,
  signal?: AbortSignal,
): Promise<LocalRegressionDiagnosis> {
  const probed = probeLocalGitDirectory(rootPath, { allowSubdirectory: false });
  const record = getLocalVerificationById(owner, verificationId);
  if (!record) {
    throw new Error('未找到对应的本机双版对照验证记录。');
  }
  const sameRoot = process.platform === 'win32'
    ? record.rootPath.toLowerCase() === probed.rootPath.toLowerCase()
    : record.rootPath === probed.rootPath;
  if (!sameRoot) {
    throw new Error('该验证记录不属于当前挂载的本地工作树。');
  }

  const failedCandSteps = record.candidateSteps.filter(step => !step.ok);
  const targetStep =
    record.candidateSteps.find(step => record.regressedCommands.includes(step.command)) ??
    failedCandSteps[0] ??
    record.candidateSteps[0];
  const baseStep = targetStep
    ? record.baselineSteps.find(step => step.command === targetStep.command)
    : record.baselineSteps[0];

  const candidateLog = [targetStep?.stdoutExcerpt, targetStep?.stderrExcerpt].filter(Boolean).join('\n');
  const baselineLog = [baseStep?.stdoutExcerpt, baseStep?.stderrExcerpt].filter(Boolean).join('\n');
  const failedAssertions = extractFailureLines(candidateLog);

  const studioFiles = listSafeWorkingTreeFiles(probed.rootPath, { maxFiles: 160, maxBytes: 96 * 1024 });
  const blastRadius = computeDiffBlastRadius(studioFiles, record.includedPaths);
  const allKnownPaths = [...new Set([...record.includedPaths, ...blastRadius.directDependents, ...blastRadius.recommendedTestFiles])];
  const stackLocs = extractStackLocations(candidateLog, allKnownPaths);

  const implicatedFiles: LocalRegressionDiagnosis['implicatedFiles'] = [];
  for (const loc of stackLocs) {
    const isChanged = record.includedPaths.includes(loc.path);
    implicatedFiles.push({
      path: loc.path,
      ...(loc.line ? { line: loc.line } : {}),
      reason: isChanged
        ? '本次工作树直接修改了该文件，且测试失败堆栈直接指向此位置。'
        : '该文件位于失败堆栈中，受本次变更的依赖链路波及。',
    });
  }
  if (!implicatedFiles.length) {
    for (const p of record.includedPaths.slice(0, 3)) {
      implicatedFiles.push({
        path: p,
        reason: '本次候选版包含该文件改动，且在叠加后触发测试状态退化。',
      });
    }
  }

  const dependencyChain = [
    ...record.includedPaths.slice(0, 3),
    ...blastRadius.directDependents.slice(0, 3),
  ];

  const isRegressed = record.regressed || record.verdict === 'regressed';
  let summary = isRegressed
    ? `命令 \`${targetStep?.command ?? '未知'}\` 在 HEAD 基线通过（退出码 ${baseStep?.exitCode ?? 0}），叠加本次改动后失败（退出码 ${targetStep?.exitCode ?? 'ERR'}）。`
    : `命令 \`${targetStep?.command ?? '未知'}\` 在候选版仍未通过（退出码 ${targetStep?.exitCode ?? 'ERR'}，故障类型：${targetStep?.failureKind ?? 'unknown'}）。`;

  let likelyRootCause =
    failedAssertions.length > 0
      ? `候选版改动导致关键断言失败：${failedAssertions[0]}。请优先核查 ${implicatedFiles.map(f => f.line ? `${f.path}:${f.line}` : f.path).join('、')}。`
      : `候选版在执行 \`${targetStep?.command ?? ''}\` 时退出码为 ${targetStep?.exitCode ?? 'ERR'}（基线退出码 ${baseStep?.exitCode ?? 'N/A'}），可能由行为契约变更、依赖缺失或返回值结构变化引起。`;

  let suggestedActions = [
    implicatedFiles[0]
      ? `优先打开 ${implicatedFiles[0].path}${implicatedFiles[0].line ? ` 第 ${implicatedFiles[0].line} 行` : ''}，对照 HEAD 差异检查返回值、边界条件或异常路径。`
      : '对照 HEAD 差异逐块检查本次未提交修改。',
    '修复后重新在双版对照舱运行相同目标与回归命令，直至回归阻断解除。',
    '若涉及复杂跨模块传导，可点击「带上下文进入智能体开发台」深入排查。',
  ];

  let engineMode: LocalRegressionDiagnosis['engineMode'] = 'log-heuristic';
  let modelLabel: string | undefined;
  const connection = selectedConnection(owner);
  if (connection && targetStep) {
    try {
      const tree = inspectLocalWorkingTree({ ...probed, updatedAt: new Date().toISOString() });
      const timeoutSignal = AbortSignal.timeout(18_000);
      const mergedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const instruction = [
        '请作为资深开源维护工程师，根据 HEAD 基线与候选版的真实测试输出差异以及本地 Diff，诊断测试回归或失败的根因。',
        '请仅输出一个 JSON 对象，包含字段：summary(一句中文总结), likelyRootCause(具体中文根因分析), suggestedActions(2~4 条可执行中文修复步骤数组)。不要输出额外解释或 Markdown 围栏。',
      ].join(' ');
      const raw = await assistant(
        owner,
        'local-regression-diagnosis',
        instruction,
        {
          command: targetStep.command,
          baselineExitCode: baseStep?.exitCode,
          candidateExitCode: targetStep.exitCode,
          baselineExcerpt: baselineLog.slice(0, 2000),
          candidateExcerpt: candidateLog.slice(0, 3500),
          changedPaths: record.includedPaths,
          diffExcerpt: tree.diffPreview.slice(0, 4000),
          dependencyChain,
        },
        [],
        mergedSignal,
      );
      const parsed = tryParseJsonObject<{
        summary?: string;
        likelyRootCause?: string;
        suggestedActions?: string[];
      }>(raw);
      if (parsed?.likelyRootCause?.trim()) {
        if (parsed.summary?.trim()) summary = parsed.summary.trim().slice(0, 220);
        likelyRootCause = parsed.likelyRootCause.trim().slice(0, 600);
        if (Array.isArray(parsed.suggestedActions) && parsed.suggestedActions.length > 0) {
          suggestedActions = parsed.suggestedActions
            .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
            .slice(0, 4)
            .map(s => s.trim().slice(0, 220));
        }
        engineMode = 'ai-model';
        modelLabel = connection.modelId;
      }
    } catch {
      // 模型失败时保留确定性日志诊断引擎结果
    }
  }

  return {
    verificationId: record.id,
    inspectedAt: new Date().toISOString(),
    engineMode,
    ...(modelLabel ? { modelLabel } : {}),
    summary,
    likelyRootCause,
    implicatedFiles,
    dependencyChain,
    failedAssertions,
    suggestedActions,
  };
}

function inferTargetTestPathAndCommand(rootPath: string, sourcePath: string): {
  targetTestPath: string;
  recommendedCommand: string;
  language: 'ts' | 'js' | 'py' | 'go' | 'rs';
} {
  const ext = extname(sourcePath).toLowerCase();
  const dir = dirname(sourcePath).replace(/\\/g, '/');
  const stem = fileStem(sourcePath);

  if (ext === '.py') {
    const testsDir = existsSync(join(rootPath, 'tests')) ? 'tests' : (dir === '.' ? 'tests' : dir);
    const targetTestPath = `${testsDir}/test_${stem}.py`;
    return { targetTestPath, recommendedCommand: `pytest ${targetTestPath}`, language: 'py' };
  }
  if (ext === '.go') {
    const targetTestPath = dir === '.' ? `${stem}_test.go` : `${dir}/${stem}_test.go`;
    const pkgArg = dir === '.' ? '.' : `./${dir}`;
    return { targetTestPath, recommendedCommand: `go test ${pkgArg}`, language: 'go' };
  }
  if (ext === '.rs') {
    const targetTestPath = `tests/${stem}_test.rs`;
    return { targetTestPath, recommendedCommand: `cargo test --test ${stem}_test`, language: 'rs' };
  }

  const isTs = ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts';
  const testExt = isTs ? '.test.ts' : ext === '.mjs' ? '.test.mjs' : '.test.js';
  const hasTestsDir = existsSync(join(rootPath, 'tests'));
  const targetTestPath = hasTestsDir
    ? `tests/${stem}${testExt}`
    : (dir === '.' ? `${stem}${testExt}` : `${dir}/${stem}${testExt}`);

  let recommendedCommand = isTs ? `npx tsx --test ${targetTestPath}` : `node --test ${targetTestPath}`;
  if (isTs) {
    try {
      const pkg = JSON.parse(readFileSync(join(rootPath, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (deps.vitest && !deps.tsx) recommendedCommand = `npx vitest run ${targetTestPath}`;
    } catch { /* 默认 tsx --test */ }
  }
  return { targetTestPath, recommendedCommand, language: isTs ? 'ts' : 'js' };
}

function buildRelativeImportPath(fromTestPath: string, toSourcePath: string, stripExt: boolean): string {
  const fromDir = dirname(fromTestPath);
  let rel = relative(fromDir, toSourcePath).replace(/\\/g, '/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  if (stripExt) rel = rel.replace(/\.[cm]?[jt]sx?$/i, '');
  return rel;
}

function buildDeterministicTestTemplate(params: {
  language: 'ts' | 'js' | 'py' | 'go' | 'rs';
  sourcePath: string;
  targetTestPath: string;
  exports: ExportSymbol[];
}): string {
  const { language, sourcePath, targetTestPath, exports } = params;
  const firstFn = exports.find(s => ['function', 'def', 'func', 'fn', 'const'].includes(s.kind));

  if (language === 'ts' || language === 'js') {
    const importPath = buildRelativeImportPath(targetTestPath, sourcePath, language === 'ts');
    const symbolName = firstFn?.name;
    const importLine = symbolName
      ? `import { ${symbolName} } from '${importPath}';`
      : `import * as targetModule from '${importPath}';`;
    const assertLine = symbolName
      ? `  assert.notEqual(typeof ${symbolName}, 'undefined', '导出符号 ${symbolName} 应可用');`
      : `  assert.ok(targetModule && typeof targetModule === 'object', '目标模块应可正常导入');`;
    return [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      importLine,
      '',
      `test('${basename(sourcePath)} 基础回归与边界验证', () => {`,
      assertLine,
      '  // TODO: 结合本次改动补充输入边界与预期返回值断言',
      '});',
      '',
    ].join('\n');
  }

  if (language === 'py') {
    const modulePath = sourcePath.replace(/\.py$/i, '').replace(/\//g, '.');
    const fnName = firstFn?.name;
    return [
      fnName ? `from ${modulePath} import ${fnName}` : `import ${modulePath} as target_module`,
      '',
      `def test_${fileStem(sourcePath)}_regression():`,
      fnName
        ? `    assert callable(${fnName})`
        : '    assert target_module is not None',
      '    # TODO: 结合本次改动补充关键边界与行为断言',
      '',
    ].join('\n');
  }

  if (language === 'go') {
    const pkgName = basename(dirname(sourcePath)) === '.' ? 'main' : basename(dirname(sourcePath)).replace(/[^A-Za-z0-9_]/g, '_');
    return [
      `package ${pkgName}`,
      '',
      'import "testing"',
      '',
      `func Test${fileStem(sourcePath).replace(/[^A-Za-z0-9]/g, '') || 'Module'}Regression(t *testing.T) {`,
      '    // TODO: 结合本次改动补充具体函数调用与断言',
      '    if testing.Short() {',
      '        t.Log("short mode baseline check")',
      '    }',
      '}',
      '',
    ].join('\n');
  }

  return [
    '#[test]',
    `fn ${fileStem(sourcePath).replace(/[^A-Za-z0-9_]/g, '_') || 'module'}_regression() {`,
    '    // TODO: 结合本次改动补充边界条件与返回值断言',
    '    assert!(true);',
    '}',
    '',
  ].join('\n');
}

/**
 * 针对维护者预审识别出的缺失测试改动文件，生成最小可运行的单元测试草案（用户确认后可受控写盘并填入双版验证）。
 */
export async function proposeLocalTestDraft(
  owner: string,
  rootPath: string,
  input: LocalTestDraftInput,
  signal?: AbortSignal,
): Promise<LocalTestDraftResult> {
  const probed = probeLocalGitDirectory(rootPath, { allowSubdirectory: false });
  const sourcePath = safePath(input.sourcePath);
  const locatedSource = locateFile(probed.rootPath, sourcePath);
  if (!locatedSource || !locatedSource.stat.isFile()) {
    throw new Error(`工作树中未找到源文件 ${sourcePath}。`);
  }
  const sourceContent = workingText(locatedSource, maxFileBytes);
  const exports = [...extractPublicExports(sourcePath, sourceContent).values()];
  const { targetTestPath, recommendedCommand, language } = inferTargetTestPathAndCommand(probed.rootPath, sourcePath);

  const existingTest = locateFile(probed.rootPath, targetTestPath);
  const exists = Boolean(existingTest && existingTest.stat.isFile());
  const beforeContent = exists && existingTest ? workingText(existingTest, maxFileBytes) : '';
  const expectedBeforeSha256 = exists ? sha256Hex(beforeContent) : undefined;

  let proposedContent = exists
    ? `${beforeContent.replace(/\s*$/, '')}\n\n${buildDeterministicTestTemplate({ language, sourcePath, targetTestPath, exports })}`
    : buildDeterministicTestTemplate({ language, sourcePath, targetTestPath, exports });
  let explanation = exists
    ? `已在既有测试文件 \`${targetTestPath}\` 末尾追加针对 \`${sourcePath}\` 的最小回归测试骨架，写盘后可立即运行 \`${recommendedCommand}\`。`
    : `已按仓库测试约定为 \`${sourcePath}\` 生成最小可执行测试草案 \`${targetTestPath}\`，写盘后可立即运行 \`${recommendedCommand}\`。`;
  let engineMode: LocalTestDraftResult['engineMode'] = 'template-heuristic';
  let modelLabel: string | undefined;
  let warning: string | undefined;

  const connection = selectedConnection(owner);
  if (connection && sourceContent.length <= 20_000) {
    try {
      const timeoutSignal = AbortSignal.timeout(18_000);
      const mergedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const instruction = [
        `请为源文件 \`${sourcePath}\` 生成可直接运行的最小单元测试文件 \`${targetTestPath}\`（测试命令：\`${recommendedCommand}\`）。`,
        exists ? '目标测试文件已存在，请保留原有全部测试用例并在末尾追加针对新改动与边界条件的测试。' : '请直接输出完整测试文件代码，使用真实相对路径导入并包含 2~3 个有意义的正常与边界断言。',
        '不要输出 Markdown 代码围栏或额外解释，不要使用“省略既有代码”占位符。',
      ].join(' ');
      const raw = await assistant(
        owner,
        'local-test-draft',
        instruction,
        {
          sourcePath,
          targetTestPath,
          recommendedCommand,
          hint: input.hint,
          sourceCode: sourceContent,
          ...(exists ? { existingTestContent: beforeContent.slice(0, 12_000) } : {}),
        },
        [],
        mergedSignal,
      );
      const candidate = raw
        .replace(/^```[a-zA-Z0-9_-]*\r?\n/, '')
        .replace(/\r?\n```\s*$/, '');
      const hasPlaceholder = /\/\/\s*\.\.\.\s*(?:existing|rest|省略)|#\s*\.\.\.\s*(?:existing|省略)/i.test(candidate);
      if (candidate.trim() && !hasPlaceholder && (!exists || candidate.length >= Math.floor(beforeContent.length * 0.8))) {
        proposedContent = candidate.endsWith('\n') ? candidate : `${candidate}\n`;
        engineMode = 'ai-model';
        modelLabel = connection.modelId;
        explanation = `已由模型（${connection.modelId}）针对 \`${sourcePath}\` 合成最小回归测试草案，请审阅后确认受控写盘。`;
      } else if (hasPlaceholder) {
        warning = '模型输出包含省略占位符，已自动回退至安全确定性测试模板。';
      }
    } catch {
      // 模型失败时无缝回退至确定性测试模板
    }
  }

  const diff = createTwoFilesPatch(`a/${targetTestPath}`, `b/${targetTestPath}`, beforeContent, proposedContent, '', '', { context: 3 }) ?? '';
  return {
    sourcePath,
    targetTestPath,
    exists,
    ...(expectedBeforeSha256 ? { expectedBeforeSha256 } : {}),
    proposedContent,
    diff,
    recommendedCommand,
    explanation,
    engineMode,
    ...(modelLabel ? { modelLabel } : {}),
    applicable: proposedContent.trim().length > 0 && proposedContent !== beforeContent,
    ...(warning ? { warning } : {}),
  };
}
