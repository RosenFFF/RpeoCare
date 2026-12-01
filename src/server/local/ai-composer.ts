import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { createTwoFilesPatch } from 'diff';
import type {
  LocalCommitDraftInput,
  LocalCommitDraftResult,
  LocalCommitSplitGroup,
  LocalCommitSplitPlan,
  LocalQuickFixInput,
  LocalQuickFixResult,
} from '../../contracts/local-dev';
import type { StudioProjectFile } from '../../contracts/studio';
import { selectedConnection } from '../models/run-config';
import { computeDiffBlastRadius } from '../studio/analyzers';
import { runSecurityGuard } from '../studio/security-guard';
import { assistant } from '../workbench/assistant';
import { getActiveBridgeTask } from './bridge-service';
import { probeGitIdentity } from './git-ops';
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
import { getLocalVerificationById, verifyRecordMatchesWorktree } from './paired-verification';

const unbornHead = '0'.repeat(40);
const maxFileBytes = 120 * 1024;

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function inferLanguage(path: string): StudioProjectFile['language'] {
  if (/\.tsx?$/i.test(path)) return 'typescript';
  if (/\.[cm]?jsx?$/i.test(path)) return 'javascript';
  if (/\.py$/i.test(path)) return 'python';
  if (/\.go$/i.test(path)) return 'go';
  if (/\.rs$/i.test(path)) return 'rust';
  if (/\.md$/i.test(path)) return 'markdown';
  if (/\.json$/i.test(path)) return 'json';
  return 'text';
}

function mineRepositoryConventions(rootPath: string): {
  conventions: string[];
  prefersChinese: boolean;
  requiresSignOff: boolean;
  commonScopes: string[];
} {
  const repo = openRepository(rootPath);
  const conventions: string[] = [];
  const commonScopes = new Set<string>();
  let prefersChinese = true;
  let requiresSignOff = false;

  if (currentHead(repo) !== unbornHead) {
    const subjects = repo
      .git(['log', '-n', '8', '--format=%s'], 1)
      .toString('utf8')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);

    if (subjects.length > 0) {
      let conventionalCount = 0;
      let cjkCount = 0;
      for (const subj of subjects) {
        const match = /^(?:feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\(([^)]+)\))?!?:/i.exec(subj);
        if (match) {
          conventionalCount += 1;
          if (match[1]) commonScopes.add(match[1].trim());
        }
        if (/[\u4e00-\u9fff]/.test(subj)) cjkCount += 1;
      }
      prefersChinese = cjkCount >= Math.ceil(subjects.length / 2);
      if (conventionalCount > 0) {
        conventions.push(`遵循仓库近期 Conventional Commits 格式 (${conventionalCount}/${subjects.length})`);
      }
      conventions.push(prefersChinese ? '近期提交偏好简体中文摘要' : '近期提交偏好英文摘要');
    }
  }

  for (const docName of ['CONTRIBUTING.md', '.github/CONTRIBUTING.md']) {
    try {
      const located = locateFile(repo.root, docName);
      if (!located || !located.stat.isFile()) continue;
      const text = workingText(located, 32 * 1024).slice(0, 4096);
      if (/conventional\s+commits|feat\(|fix\(/i.test(text)) {
        conventions.push(`匹配 ${docName} Conventional Commits 要求`);
      }
      if (/signed-off-by|dco|--signoff/i.test(text)) {
        requiresSignOff = true;
        conventions.push(`遵循 ${docName} DCO Sign-off 提醒`);
      }
      break;
    } catch {
      // 忽略超限或不可读贡献文档
    }
  }

  if (conventions.length === 0) {
    conventions.push('采用标准开源 Conventional Commits 规范');
  }

  return {
    conventions: [...new Set(conventions)],
    prefersChinese,
    requiresSignOff,
    commonScopes: [...commonScopes].slice(0, 4),
  };
}

function inferScopeAndType(
  paths: string[],
  preferredType: LocalCommitDraftInput['preferredType'],
  hasBugIssue: boolean,
): { commitType: string; scope: string } {
  const allDocs = paths.every(p => /(?:^docs\/|\.md$|^README|^CONTRIBUTING|^LICENSE)/i.test(p));
  const allTests = paths.every(p => /(?:^tests?\/|__tests__|\.(?:test|spec)\.|_test\.(?:go|py)$)/i.test(p));

  let commitType = preferredType && preferredType !== 'auto' ? preferredType : '';
  if (!commitType) {
    if (allDocs) commitType = 'docs';
    else if (allTests) commitType = 'test';
    else if (hasBugIssue) commitType = 'fix';
    else commitType = 'feat';
  }

  const scopeCandidates = paths
    .map(p => {
      const parts = p.split('/');
      if (parts[0] === 'src' && parts.length >= 3) return parts[1] === 'features' || parts[1] === 'server' ? parts[2] : parts[1];
      if (parts.length >= 2) return parts[0];
      return basename(p).replace(/\.[a-z0-9]+$/i, '');
    })
    .filter(Boolean);

  const uniqueScopes = [...new Set(scopeCandidates)];
  const scope = uniqueScopes.length === 1 ? uniqueScopes[0] : uniqueScopes[0] || 'workspace';
  return { commitType, scope };
}

function buildHeuristicCommitDraft(params: {
  files: Array<{ path: string; kind: string; additions?: number; deletions?: number }>;
  commitType: string;
  scope: string;
  prefersChinese: boolean;
  issueTitle?: string;
  attachedIssueRef?: string;
  attachedVerificationSummary?: string;
  signoffTrailer?: string;
  customHint?: string;
}): { subject: string; body: string; fullMessage: string } {
  const {
    files,
    commitType,
    scope,
    prefersChinese,
    issueTitle,
    attachedIssueRef,
    attachedVerificationSummary,
    signoffTrailer,
    customHint,
  } = params;

  const focusNames = files
    .slice(0, 2)
    .map(f => basename(f.path))
    .join(prefersChinese ? ' 与 ' : ' & ');

  let summaryText: string;
  if (customHint?.trim()) {
    summaryText = customHint.trim().slice(0, 50);
  } else if (issueTitle?.trim()) {
    summaryText = prefersChinese
      ? `处理 ${issueTitle.trim().slice(0, 42)}`
      : `resolve ${issueTitle.trim().slice(0, 46)}`;
  } else if (prefersChinese) {
    const verb =
      commitType === 'fix'
        ? '修复并加固'
        : commitType === 'docs'
          ? '更新文档说明'
          : commitType === 'test'
            ? '补充回归测试用例'
            : commitType === 'refactor'
              ? '重构整理'
              : '完善';
    summaryText = `${verb} ${focusNames}${files.length > 2 ? ` 等 ${files.length} 个文件` : ''}`;
  } else {
    summaryText = `update ${focusNames}${files.length > 2 ? ` and ${files.length - 2} more files` : ''}`;
  }

  const subject = `${commitType}(${scope}): ${summaryText}`.slice(0, 72);
  const bullets = files.slice(0, 6).map(file => {
    const actionLabel = prefersChinese
      ? file.kind === 'added' || file.kind === 'untracked'
        ? '新增'
        : file.kind === 'deleted'
          ? '移除'
          : '更新'
      : file.kind;
    const stats =
      file.additions !== undefined || file.deletions !== undefined
        ? ` (+${file.additions ?? 0}/-${file.deletions ?? 0})`
        : '';
    return `- ${actionLabel} \`${file.path}\`${stats}`;
  });
  if (files.length > 6) {
    bullets.push(prefersChinese ? `- 其余 ${files.length - 6} 个关联文件同步调整` : `- plus ${files.length - 6} related files`);
  }

  const trailers: string[] = [];
  if (attachedIssueRef) trailers.push(attachedIssueRef);
  if (attachedVerificationSummary) trailers.push(attachedVerificationSummary);
  if (signoffTrailer) trailers.push(signoffTrailer);

  const bodyParts = [bullets.join('\n'), ...(trailers.length ? [trailers.join('\n')] : [])].filter(Boolean);
  const body = bodyParts.join('\n\n');
  const fullMessage = body ? `${subject}\n\n${body}` : subject;
  return { subject, body, fullMessage };
}

/**
 * 结合本机真实 Git Diff、仓库历史 Commit 风格、CONTRIBUTING 规范、挂起 Issue 与双版验证回执起草规范化提交说明。
 */
export async function composeLocalCommitDraft(
  owner: string,
  rootPath: string,
  input: LocalCommitDraftInput = {},
  signal?: AbortSignal,
): Promise<LocalCommitDraftResult> {
  const probed = probeLocalGitDirectory(rootPath, { allowSubdirectory: false });
  const tree = inspectLocalWorkingTree({ ...probed, updatedAt: new Date().toISOString() });
  if (tree.clean || tree.files.length === 0) {
    throw new Error('当前工作树没有未提交变更，无需起草提交说明。');
  }

  const requestedSet = input.paths?.length ? new Set(input.paths.map(p => safePath(p))) : null;
  let targetFiles = requestedSet
    ? tree.files.filter(f => requestedSet.has(f.path))
    : tree.files.filter(f => f.staged);
  if (targetFiles.length === 0 && !requestedSet) {
    targetFiles = tree.files;
  }
  if (targetFiles.length === 0) {
    throw new Error('所选路径在当前工作树中没有未提交改动。');
  }

  const mined = mineRepositoryConventions(probed.rootPath);
  const detectedConventions = [...mined.conventions];

  const activeBridge = input.attachIssue !== false ? getActiveBridgeTask(owner) : null;
  let attachedIssueRef: string | undefined;
  if (activeBridge && activeBridge.status === 'active') {
    const ident = activeBridge.externalIssueIdent || activeBridge.issueNumber;
    if (ident) {
      attachedIssueRef = `Refs #${ident}`;
      detectedConventions.push(`关联挂起开源任务 #${ident}`);
    }
  }

  let attachedVerificationSummary: string | undefined;
  let verificationMatched: boolean | undefined;
  let verificationSkippedReason: string | undefined;
  if (input.localVerificationId) {
    const record = getLocalVerificationById(owner, input.localVerificationId);
    if (!record) {
      verificationMatched = false;
      verificationSkippedReason = '未找到对应的本机双版验证记录，未附带验证脚注。';
    } else if (record.regressed || record.verdict === 'regressed') {
      verificationMatched = false;
      verificationSkippedReason = '该次验证检出正常行为回归，禁止附带通过脚注。';
    } else if (record.verdict !== 'improved' && record.verdict !== 'regression-clean') {
      verificationMatched = false;
      verificationSkippedReason = '该次验证未达到通过结论，未附带验证脚注。';
    } else {
      const check = verifyRecordMatchesWorktree(
        record,
        probed.rootPath,
        targetFiles.map(f => f.path),
      );
      if (!check.matched) {
        verificationMatched = false;
        verificationSkippedReason = check.reason || '验证后工作树代码已变动，差异指纹不匹配，未附带验证脚注。';
      } else {
        verificationMatched = true;
        if (record.verdict === 'improved') {
          attachedVerificationSummary = `Verified-by: RepoCare Local Paired Check (bugfix-improved, ${record.id.slice(0, 8)})`;
          detectedConventions.push('附带指纹匹配的本机双版修复对照证据脚注');
        } else {
          attachedVerificationSummary = `Checked-by: RepoCare Local Regression Guard (no-regression, ${record.id.slice(0, 8)})`;
          detectedConventions.push('附带指纹匹配的本机防退化对照脚注（未证明原版故障）');
        }
      }
    }
  }

  let signoffTrailer: string | undefined;
  const shouldSignoff = input.signoff === true || (input.signoff !== false && mined.requiresSignOff);
  if (shouldSignoff) {
    try {
      const identity = probeGitIdentity(probed.rootPath);
      if (identity.configured && identity.userName && identity.userEmail) {
        signoffTrailer = `Signed-off-by: ${identity.userName} <${identity.userEmail}>`;
        detectedConventions.push('已自动附加 DCO Signed-off-by 签章脚注');
      } else {
        detectedConventions.push('仓库要求 DCO 签章，但尚未配置 git user.name/email');
      }
    } catch {
      // 读取身份失败时忽略签章生成
    }
  }

  const { commitType, scope } = inferScopeAndType(
    targetFiles.map(f => f.path),
    input.preferredType,
    Boolean(activeBridge),
  );

  const fallback = buildHeuristicCommitDraft({
    files: targetFiles,
    commitType,
    scope,
    prefersChinese: mined.prefersChinese,
    issueTitle: activeBridge?.issueTitle,
    attachedIssueRef,
    attachedVerificationSummary,
    signoffTrailer,
    customHint: input.customHint,
  });

  const connection = selectedConnection(owner);
  if (connection) {
    try {
      const timeoutSignal = AbortSignal.timeout(15_000);
      const mergedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const instruction = [
        '请仅依据提供的受限 Git Diff 摘要生成符合 Conventional Commits 规范的提交说明。',
        `第一行标题格式：${commitType}(${scope}): <不超过 50 字的精炼摘要>，使用${mined.prefersChinese ? '简体中文' : '英文'}。`,
        '空一行后用 2~4 条 `- ` 列表说明核心改动意图，不要输出 Markdown 代码围栏或客套话。',
      ].join(' ');
      const rawContent = await assistant(
        owner,
        'local-commit-draft',
        instruction,
        {
          files: targetFiles.map(f => ({
            path: f.path,
            kind: f.kind,
            additions: f.additions,
            deletions: f.deletions,
          })),
          diffExcerpt: tree.diffPreview.slice(0, 6000),
          issueTitle: activeBridge?.issueTitle,
          customHint: input.customHint,
        },
        [],
        mergedSignal,
      );
      const rawText = rawContent
        .replace(/^```[a-z]*\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();

      if (rawText) {
        const lines = rawText.split(/\r?\n/);
        const aiSubject = lines[0].trim().slice(0, 72);
        const aiBodyCore = lines.slice(1).join('\n').trim();
        const trailers = [attachedIssueRef, attachedVerificationSummary, signoffTrailer].filter(Boolean).join('\n');
        const fullBody = [aiBodyCore, trailers].filter(Boolean).join('\n\n');
        return {
          subject: aiSubject || fallback.subject,
          body: fullBody,
          fullMessage: fullBody ? `${aiSubject || fallback.subject}\n\n${fullBody}` : (aiSubject || fallback.subject),
          engineMode: 'ai-model',
          modelLabel: connection.modelId,
          detectedConventions,
          includedPaths: targetFiles.map(f => f.path),
          ...(attachedIssueRef ? { attachedIssueRef } : {}),
          ...(attachedVerificationSummary ? { attachedVerificationSummary } : {}),
          ...(verificationMatched !== undefined ? { verificationMatched } : {}),
          ...(verificationSkippedReason ? { verificationSkippedReason } : {}),
        };
      }
    } catch {
      // 模型超时或不可达时平滑降级至本地确定性合成引擎
    }
  }

  return {
    subject: fallback.subject,
    body: fallback.body,
    fullMessage: fallback.fullMessage,
    engineMode: 'heuristic',
    detectedConventions,
    includedPaths: targetFiles.map(f => f.path),
    ...(attachedIssueRef ? { attachedIssueRef } : {}),
    ...(attachedVerificationSummary ? { attachedVerificationSummary } : {}),
    ...(verificationMatched !== undefined ? { verificationMatched } : {}),
    ...(verificationSkippedReason ? { verificationSkippedReason } : {}),
  };
}

const secretLiteralPattern = /['"`](?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})['"`]/g;
const secretDetectPattern = /['"`](?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})['"`]/;

function buildManualFixAdvice(input: LocalQuickFixInput): string {
  const suggestion = input.suggestion?.trim();
  const ruleLabel = input.rule ? `（规则：${input.rule}）` : '';
  return suggestion
    ? `该发现${ruleLabel}涉及程序语义或业务逻辑变更，确定性正则规则不执行自动改写，避免破坏运行行为。建议参考：${suggestion}`
    : `该发现${ruleLabel}涉及程序语义变更，确定性规则不执行自动改写；请结合上下文人工修改，或在设置中连接代码模型后生成候选补丁。`;
}

function validateAiModelCandidate(beforeContent: string, candidate: string): string | null {
  const beforeLines = beforeContent.split(/\r?\n/);
  const afterLines = candidate.split(/\r?\n/);
  if (beforeLines.length >= 12 && afterLines.length < Math.ceil(beforeLines.length * 0.55)) {
    return '模型返回的候选文件内容疑似被截断（行数大幅减少），已降级为仅建议模式，禁止盲写覆盖。';
  }
  const hadExports = /^\s*export\s+/m.test(beforeContent);
  const hasExports = /^\s*export\s+/m.test(candidate);
  if (hadExports && !hasExports) {
    return '模型返回的候选文件丢失了原有模块导出声明，已降级为仅建议模式以保护接口兼容性。';
  }
  if (/\/\/\s*\.\.\.\s*(?:existing|rest|unchanged|省略)|#\s*\.\.\.\s*(?:existing|省略)|\/\*\s*\.\.\.\s*省略/i.test(candidate)) {
    return '模型输出包含省略占位符而非完整源码，已降级为仅建议模式，请手动应用对应改动。';
  }
  return null;
}

/**
 * 仅执行不破坏程序语义且严格按语言区分的确定性正则安全收敛；
 * 涉及语义重构的风险一律返回 advisoryOnly，不伪造自动补丁。
 */
function applySafeDeterministicRuleFix(
  beforeContent: string,
  language: StudioProjectFile['language'],
  input: LocalQuickFixInput,
): {
  proposedContent: string;
  explanation: string;
  applicable: boolean;
  advisoryOnly: boolean;
  engineMode: 'regex-rule' | 'none';
} {
  const lines = beforeContent.split('\n');
  const hasExplicitLine = typeof input.line === 'number' && input.line >= 1 && input.line <= lines.length;
  const targetIdx = hasExplicitLine ? input.line! - 1 : -1;

  const transformSafeLine = (line: string): { next: string; note?: string } => {
    // 1. 按目标语言安全收敛硬编码敏感密钥字面量
    if (secretDetectPattern.test(line)) {
      if (language === 'typescript' || language === 'javascript') {
        return {
          next: line.replace(secretLiteralPattern, "process.env.API_SECRET_KEY ?? ''"),
          note: '已按 JS/TS 语法将硬编码敏感密钥收敛为 process.env.API_SECRET_KEY 环境变量读取。',
        };
      }
      if (language === 'python') {
        const hasOsImport = /^\s*(?:import\s+os\b|from\s+os\s+import\b)/m.test(beforeContent);
        return {
          next: line.replace(secretLiteralPattern, 'os.environ.get("API_SECRET_KEY", "")'),
          note: hasOsImport
            ? '已按 Python 语法将硬编码敏感密钥收敛为 os.environ.get("API_SECRET_KEY", "") 读取。'
            : '已按 Python 语法将硬编码敏感密钥收敛为 os.environ.get("API_SECRET_KEY", "") 读取（请确认文件顶部已 import os）。',
        };
      }
      if (language === 'go') {
        return {
          next: line.replace(secretLiteralPattern, 'os.Getenv("API_SECRET_KEY")'),
          note: '已按 Go 语法将硬编码敏感密钥收敛为 os.Getenv("API_SECRET_KEY") 读取（请确认已导入 "os"）。',
        };
      }
      if (language === 'rust') {
        return {
          next: line.replace(secretLiteralPattern, 'std::env::var("API_SECRET_KEY").unwrap_or_default()'),
          note: '已按 Rust 语法将硬编码敏感密钥收敛为 std::env::var 环境变量读取。',
        };
      }
    }

    // 2. JS/TS 分页无界 DoS 防护（纯上下界钳制，不改变正常区间行为）
    if (
      (language === 'typescript' || language === 'javascript') &&
      /pageSize\s*=\s*Number\(([^)]*)\)/.test(line) &&
      !line.includes('Math.min')
    ) {
      return {
        next: line.replace(
          /pageSize\s*=\s*Number\(([^)]*)\)/,
          'pageSize = Math.min(100, Math.max(1, Number($1) || 20))',
        ),
        note: '已为分页大小参数增加 [1, 100] 上下界钳制，消除大查询内存耗尽隐患。',
      };
    }

    // 3. Python subprocess 显式列表参数上的 shell=True 收敛（字符串命令不自动改写以免运行崩溃）
    if (
      language === 'python' &&
      /\bsubprocess\.(?:run|Popen|call|check_call|check_output)\s*\(\s*\[/.test(line) &&
      /\bshell\s*=\s*True\b/.test(line)
    ) {
      return {
        next: line.replace(/\bshell\s*=\s*True\b/g, 'shell=False'),
        note: '已将 Python 列表参数子进程调用中的 shell=True 安全收敛为 shell=False。',
      };
    }

    return { next: line };
  };

  if (targetIdx >= 0) {
    const res = transformSafeLine(lines[targetIdx]);
    if (res.next !== lines[targetIdx]) {
      lines[targetIdx] = res.next;
      return {
        proposedContent: lines.join('\n'),
        explanation: res.note ?? '已针对目标风险行生成安全确定性修复。',
        applicable: true,
        advisoryOnly: false,
        engineMode: 'regex-rule',
      };
    }
    return {
      proposedContent: beforeContent,
      explanation: buildManualFixAdvice(input),
      applicable: false,
      advisoryOnly: true,
      engineMode: 'none',
    };
  }

  // 未指定行号时仅允许唯一定位硬编码密钥字面量，绝不跨行盲目改写业务逻辑。
  for (let i = 0; i < lines.length; i += 1) {
    if (!secretDetectPattern.test(lines[i])) continue;
    const res = transformSafeLine(lines[i]);
    if (res.next !== lines[i]) {
      lines[i] = res.next;
      return {
        proposedContent: lines.join('\n'),
        explanation: res.note ?? '已将检测到的硬编码密钥收敛为环境变量读取。',
        applicable: true,
        advisoryOnly: false,
        engineMode: 'regex-rule',
      };
    }
  }

  return {
    proposedContent: beforeContent,
    explanation: buildManualFixAdvice(input),
    applicable: false,
    advisoryOnly: true,
    engineMode: 'none',
  };
}

/**
 * 针对本地工作树文件的增量静态安全风险生成原地微补丁预览（含乐观锁 SHA-256 与修复前后评分对比）。
 */
export async function proposeLocalQuickFix(
  owner: string,
  rootPath: string,
  input: LocalQuickFixInput,
  signal?: AbortSignal,
): Promise<LocalQuickFixResult> {
  const probed = probeLocalGitDirectory(rootPath, { allowSubdirectory: false });
  const relPath = safePath(input.path);
  const located = locateFile(probed.rootPath, relPath);
  if (!located) {
    throw new Error(`工作树中未找到文件 ${relPath}。`);
  }
  const beforeContent = workingText(located, maxFileBytes);
  const expectedBeforeSha256 = sha256Hex(beforeContent);
  const language = inferLanguage(relPath);

  const beforeFile: StudioProjectFile = {
    path: relPath,
    language,
    size: Buffer.byteLength(beforeContent, 'utf8'),
    content: beforeContent,
  };
  const beforeSecurity = runSecurityGuard(beforeContent, [beforeFile]);

  let proposedContent = '';
  let explanation = '';
  let engineMode: LocalQuickFixResult['engineMode'] = 'none';
  let advisoryOnly = false;
  let warning: string | undefined;

  const connection = selectedConnection(owner);
  if (connection && beforeContent.length <= 24_000) {
    try {
      const timeoutSignal = AbortSignal.timeout(18_000);
      const mergedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const rawFix = await assistant(
        owner,
        'local-quick-fix',
        '请仅针对指定的静态安全发现对源码做最小化定点修复，严格保留其余所有业务逻辑、导出签名与格式。只输出修复后的完整源码正文，不要添加 Markdown 代码围栏或额外解释。',
        {
          path: relPath,
          rule: input.rule,
          line: input.line,
          message: input.message,
          suggestion: input.suggestion,
          sourceCode: beforeContent,
        },
        [],
        mergedSignal,
      );
      const candidate = rawFix
        .replace(/^```[a-zA-Z0-9_-]*\r?\n/, '')
        .replace(/\r?\n```\s*$/, '');
      if (candidate.trim() && candidate !== beforeContent) {
        const integrityWarning = validateAiModelCandidate(beforeContent, candidate);
        proposedContent = candidate;
        engineMode = 'ai-model';
        if (integrityWarning) {
          advisoryOnly = true;
          warning = integrityWarning;
          explanation = `模型（${connection.modelId}）返回的候选补丁未通过完整性校验，请人工审阅参考。`;
        } else {
          explanation = `已由模型（${connection.modelId}）针对 ${input.rule || '安全风险'} 生成定点修复候选。`;
        }
      }
    } catch {
      // 模型不可用时回退至安全确定性正则规则或人工修复建议
    }
  }

  if (!proposedContent) {
    const det = applySafeDeterministicRuleFix(beforeContent, language, input);
    proposedContent = det.proposedContent;
    explanation = det.explanation;
    engineMode = det.engineMode;
    advisoryOnly = det.advisoryOnly;
  }

  const applicable = proposedContent !== beforeContent && !advisoryOnly;
  const afterFile: StudioProjectFile = {
    path: relPath,
    language,
    size: Buffer.byteLength(proposedContent, 'utf8'),
    content: proposedContent,
  };
  const afterSecurity = runSecurityGuard(proposedContent, [afterFile]);
  const diff = applicable
    ? createTwoFilesPatch(`a/${relPath}`, `b/${relPath}`, beforeContent, proposedContent, '', '', {
        context: 3,
      }) ?? ''
    : '';

  return {
    path: relPath,
    expectedBeforeSha256,
    beforeContent,
    proposedContent,
    diff,
    explanation,
    engineMode,
    applicable,
    ...(advisoryOnly ? { advisoryOnly: true } : {}),
    ...(warning ? { warning } : {}),
    beforeScore: beforeSecurity.score,
    afterScore: afterSecurity.score,
    remainingFindings: afterSecurity.findings.length,
    afterSecurity,
  };
}

function classifyPathSplitBucket(path: string): {
  bucketKey: string;
  commitType: LocalCommitSplitGroup['commitType'];
  scope: string;
  title: string;
  rationale: string;
} {
  if (/(?:^docs\/|\.md$|^README|^CONTRIBUTING|^LICENSE|^CHANGELOG)/i.test(path)) {
    return {
      bucketKey: 'docs',
      commitType: 'docs',
      scope: 'docs',
      title: '文档与开源治理说明更新',
      rationale: '纯文档与治理说明改动建议独立提交，方便维护者快速审阅并避免与代码 Diff 混杂。',
    };
  }
  if (/(?:^tests?\/|__tests__|specs?\/|\.(?:test|spec)\.|_test\.(?:go|py)$)/i.test(path)) {
    return {
      bucketKey: 'tests',
      commitType: 'test',
      scope: 'tests',
      title: '单元测试与回归用例补充',
      rationale: '测试改动集中为独立提交或紧随对应业务提交，便于 CI 与维护者复核覆盖情况。',
    };
  }
  if (/^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig\.json|eslint\.config\.|next\.config\.|Cargo\.toml|go\.mod|pyproject\.toml|\.github\/|\.gitee\/)/i.test(path)) {
    return {
      bucketKey: 'chore',
      commitType: 'chore',
      scope: 'config',
      title: '工程配置、依赖清单与 CI 调整',
      rationale: '构建配置、依赖或工作流调整单独拆分，有助于定位环境变更并降低回滚风险。',
    };
  }
  const parts = path.split('/');
  const domain =
    parts[0] === 'src' && parts.length >= 3
      ? `${parts[1]}/${parts[2]}`
      : parts.length >= 2
        ? parts[0]
        : 'root';
  const scope = domain.split('/').pop() || 'core';
  return {
    bucketKey: `code:${domain}`,
    commitType: 'feat',
    scope,
    title: `${domain} 模块源码变更`,
    rationale: `归属于同一模块边界 \`${domain}\` 的源码变更聚合为一个原子提交。`,
  };
}

/**
 * 将本地多文件脏工作树按模块边界与依赖关系智能拆分为 2~N 个原子提交组（Commit Split）。
 * 严格校验返回的所有路径均来自当前真实工作树，杜绝 AI 编造路径或重复分组。
 */
export async function planLocalCommitSplits(
  owner: string,
  rootPath: string,
  signal?: AbortSignal,
): Promise<LocalCommitSplitPlan> {
  const probed = probeLocalGitDirectory(rootPath, { allowSubdirectory: false });
  const repo = openRepository(probed.rootPath);
  const tree = inspectLocalWorkingTree({ ...probed, updatedAt: new Date().toISOString() }, { repo });
  const files = tree.files.filter(f => f.bridgeable);

  if (files.length === 0) {
    throw new Error('当前工作树没有可拆分提交的文本变更文件。');
  }

  const allPaths = files.map(f => f.path);
  const validPathSet = new Set(allPaths);
  const activeBridge = getActiveBridgeTask(owner);
  const hasBugIssue = Boolean(activeBridge?.status === 'active');

  // 1. 确定性模块与依赖边界聚类
  const buckets = new Map<
    string,
    {
      commitType: LocalCommitSplitGroup['commitType'];
      scope: string;
      title: string;
      rationale: string;
      paths: string[];
    }
  >();

  for (const file of files) {
    const bucket = classifyPathSplitBucket(file.path);
    const resolvedType = bucket.commitType === 'feat' && hasBugIssue ? 'fix' : bucket.commitType;
    const existing = buckets.get(bucket.bucketKey);
    if (existing) {
      existing.paths.push(file.path);
    } else {
      buckets.set(bucket.bucketKey, {
        commitType: resolvedType,
        scope: bucket.scope,
        title: bucket.title,
        rationale: bucket.rationale,
        paths: [file.path],
      });
    }
  }

  // 若分组过多（>6），将零散小代码组按一级目录合并
  const rawGroups = [...buckets.entries()];
  const heuristicGroups: LocalCommitSplitGroup[] = rawGroups.map(([key, bucket], idx) => {
    const focus = bucket.paths.slice(0, 2).map(p => basename(p)).join(' 与 ');
    const more = bucket.paths.length > 2 ? ` 等 ${bucket.paths.length} 个文件` : '';
    const verb =
      bucket.commitType === 'docs'
        ? '更新文档'
        : bucket.commitType === 'test'
          ? '补充回归测试'
          : bucket.commitType === 'chore'
            ? '调整工程配置'
            : bucket.commitType === 'fix'
              ? '修复'
              : '更新';
    const subject = `${bucket.commitType}(${bucket.scope}): ${verb} ${focus}${more}`.slice(0, 72);
    const body = bucket.paths.map(p => `- 更新 \`${p}\``).join('\n');
    return {
      id: createHash('sha256').update(`${key}:${idx}:${bucket.paths.join(',')}`).digest('hex').slice(0, 10),
      title: bucket.title,
      commitType: bucket.commitType,
      scope: bucket.scope,
      paths: bucket.paths,
      suggestedMessage: `${subject}\n\n${body}`,
      rationale: bucket.rationale,
    };
  });

  // 2. 若已配置模型且存在至少 2 个变更文件，调用模型优化拆分与提交说明
  const connection = selectedConnection(owner);
  if (connection && files.length >= 2) {
    try {
      const studioFiles = listSafeWorkingTreeFiles(probed.rootPath, { maxFiles: 120, maxBytes: 80 * 1024 });
      const blastRadius = computeDiffBlastRadius(studioFiles, allPaths);
      const timeoutSignal = AbortSignal.timeout(18_000);
      const mergedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
      const instruction = [
        '请将当前本地工作树的未提交变更文件拆分为 1~5 个语义高内聚、方便开源维护者逐个 Review 的原子提交组。',
        '只返回 JSON 数组，每项包含：title(简短中文组名), commitType("feat"|"fix"|"refactor"|"docs"|"test"|"chore"|"perf"), scope(英文短作用域), paths(严格取自 files 列表的路径数组，各组不得重复), suggestedMessage(符合 Conventional Commits 的完整中文提交说明), rationale(一句话拆分理由)。',
        '不要输出 Markdown 围栏或多余解释，严禁编造任何不在 files 中的文件路径。',
      ].join(' ');
      const raw = await assistant(
        owner,
        'local-commit-split-plan',
        instruction,
        {
          files: files.map(f => ({ path: f.path, kind: f.kind, additions: f.additions, deletions: f.deletions })),
          diffExcerpt: tree.diffPreview.slice(0, 6000),
          directDependents: blastRadius.directDependents.slice(0, 10),
          issueTitle: activeBridge?.issueTitle,
        },
        [],
        mergedSignal,
      );
      const cleaned = raw.replace(/^```(?:json)?\r?\n/i, '').replace(/\r?\n```\s*$/, '').trim();
      const start = cleaned.indexOf('[');
      const end = cleaned.lastIndexOf(']');
      if (start >= 0 && end > start) {
        const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Array<{
          title?: string;
          commitType?: string;
          scope?: string;
          paths?: string[];
          suggestedMessage?: string;
          rationale?: string;
        }>;
        if (Array.isArray(parsed) && parsed.length > 0) {
          const used = new Set<string>();
          const validTypes = new Set<LocalCommitSplitGroup['commitType']>(['feat', 'fix', 'refactor', 'docs', 'test', 'chore', 'perf']);
          const aiGroups: LocalCommitSplitGroup[] = [];
          for (let i = 0; i < parsed.length && aiGroups.length < 6; i += 1) {
            const g = parsed[i];
            if (!g || !Array.isArray(g.paths)) continue;
            const groupPaths: string[] = [];
            for (const p of g.paths) {
              if (typeof p === 'string' && validPathSet.has(p) && !used.has(p)) {
                used.add(p);
                groupPaths.push(p);
              }
            }
            if (!groupPaths.length) continue;
            const commitType: LocalCommitSplitGroup['commitType'] = validTypes.has(g.commitType as LocalCommitSplitGroup['commitType'])
              ? (g.commitType as LocalCommitSplitGroup['commitType'])
              : 'chore';
            const scope = (g.scope || 'workspace').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 24) || 'workspace';
            const title = (g.title || `${scope} 变更`).trim().slice(0, 48);
            const suggestedMessage = (g.suggestedMessage || `${commitType}(${scope}): ${title}`).trim().slice(0, 1200);
            const rationale = (g.rationale || '按模块边界与提交意图聚类的原子改动组。').trim().slice(0, 220);
            aiGroups.push({
              id: createHash('sha256').update(`ai:${i}:${groupPaths.join(',')}`).digest('hex').slice(0, 10),
              title,
              commitType,
              scope,
              paths: groupPaths,
              suggestedMessage,
              rationale,
            });
          }
          if (aiGroups.length > 0) {
            const ungroupedPaths = allPaths.filter(p => !used.has(p));
            return {
              inspectedAt: new Date().toISOString(),
              engineMode: 'ai-model',
              modelLabel: connection.modelId,
              totalFiles: allPaths.length,
              groups: aiGroups,
              ungroupedPaths,
            };
          }
        }
      }
    } catch {
      // 模型不可用时平滑回退至确定性模块与依赖边界聚类
    }
  }

  return {
    inspectedAt: new Date().toISOString(),
    engineMode: 'graph-heuristic',
    totalFiles: allPaths.length,
    groups: heuristicGroups,
    ungroupedPaths: [],
  };
}
