import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentArtifact, AgentPatchFile, MaintenanceTask } from '@/contracts/agent';
import type { GitItem, ReproductionPlan, ReproductionStep } from '@/contracts/workbench';
import type { VerificationContext, VerificationRequirement, VerificationFramework } from '@/contracts/maintenance-verification';
import { validateReproductionPlan } from '../reproduction/plan';
import { assertReadableSource, repositoryPath } from '../agent/repository';
import { githubApi, repoPath } from '../github/api';
import { pytestCommand, pythonUnittestCommand, nodeTestCommand, nodeTestPaths, verificationTestCommand, commandTokens } from '../../../reproduction/commands.mjs';

export const verificationRequirementsSchema = z.array(z.object({
  text: z.string().trim().min(3).max(500), quote: z.string().trim().min(5).max(1200),
  command: z.string().min(1).max(500), failureSignal: z.string().trim().min(5).max(200),
  changedPaths: z.array(z.string().min(1).max(400)).min(1).max(4),
}).strict()).min(1).max(8);

function verificationLanguage(commands: string[]) {
  if (!commands.every(verificationTestCommand)) throw new Error('仅支持 pytest、unittest 或 Node.js/TypeScript 测试命令。');
  const node = commands.map(nodeTestCommand);
  if (node.some(Boolean) && !node.every(Boolean)) throw new Error('同一对照计划不能混用 Python 与 Node.js 测试。');
  return node.every(Boolean) ? 'Node.js' : 'Python';
}

export function maintenanceTestPlan(input: { requirements: unknown; language?: 'Python' | 'Node.js'; regressionCommands?: string[]; setupCommands?: string[]; missingInformation?: string[]; scopeLimitations?: string[] }): ReproductionPlan {
  const requirements = verificationRequirementsSchema.parse(input.requirements);
  const commands = [...new Set([...requirements.map(requirement => requirement.command), ...(input.regressionCommands || [])])];
  const language = verificationLanguage(commands);
  if (input.language && input.language !== language) throw new Error('声明的语言与测试命令不匹配。');
  return validateReproductionPlan({ mode: 'test', confidence: 'medium', summary: `逐条需求对照：${requirements.map(requirement => requirement.text).join('；')}`.slice(0, 1800),
    environment: { language, dependencies: input.setupCommands?.length ? ['仅准备已列出的依赖命令；需人工核对来源。'] : [] },
    setup: (input.setupCommands || []).map(command => ({ type: 'run-command', command })),
    steps: commands.map(command => ({ type: 'run-test', command })), oracle: { type: 'all-steps-pass', value: '所有计划内验证命令退出码为 0' },
    expected: '目标需求测试和额外回归命令均通过。', evidence: ['stdout', 'stderr', 'test-result'],
    risks: ['测试与原文要求的语义对应仍需人工核对。'], missingInformation: input.missingInformation || [], ...(input.scopeLimitations ? { scopeLimitations: input.scopeLimitations } : {}), requiresHumanApproval: true });
}
export const verificationHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const testPath = (path: string) => /(^|\/)(?:tests?|testing|__tests__|specs?)\/|(^|\/)(?:test_[^/]+\.py|[^/]+_test\.py|conftest\.py|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?)$/.test(path);

function requirementTarget(command: string): { framework: VerificationFramework; paths: string[] } {
  const parts = commandTokens(command);
  if (pytestCommand(command)) {
    const args = parts.slice(parts[0] === 'pytest' ? 1 : 3).filter(token => !/^(?:-[qvsx]+|--(?:quiet|verbose|disable-warnings|no-header|no-summary)|--(?:tb|color|capture|maxfail)=[\w-]+)$/.test(token));
    if (args.length !== 1 || !/^[A-Za-z0-9_./-]+\.py::[A-Za-z_]\w*(?:::[A-Za-z_]\w*)?(?:\[[^\r\n]*\])?$/.test(args[0])) throw new Error('每条要求需使用一个明确的 pytest 文件.py::用例节点。');
    return { framework: 'pytest', paths: [args[0].split('::')[0]] };
  }
  if (pythonUnittestCommand(command)) {
    const args = parts.slice(3).filter(token => !/^(?:-[vqfb]+|--(?:verbose|quiet|failfast|buffer|locals))$/.test(token));
    if (args.length !== 1 || !/^(?:[A-Za-z_]\w*\.){2,}test\w*$/.test(args[0])) throw new Error('每条要求需使用一个明确的 unittest 模块.类.方法。');
    return { framework: 'unittest', paths: [args[0].split('.').slice(0, -2).join('/') + '.py'] };
  }
  if (!nodeTestCommand(command) || parts[0] === 'npm') throw new Error('目标要求需使用明确的测试文件；npm 脚本可用于回归。');
  const paths = nodeTestPaths(parts);
  if (!paths.length || paths.some(path => !/(?:\.(?:test|spec)\.|(?:^|\/)(?:tests?|__tests__)\/.+\.)(?:[cm]?[jt]s|[jt]sx)$/.test(path))) throw new Error('每条要求必须指定明确的 JS/TS 测试文件，而非目录或完整套件。');
  return { framework: parts[0] === 'node' ? 'node-test' : parts[1] === 'tsx' ? 'tsx-test' : 'vitest', paths };
}

const dependencyPath = /(^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|requirements[^/]*\.txt|uv\.lock|poetry\.lock|go\.mod|go\.sum)$/;

function sources(item: GitItem) {
  return [
    { label: `#${item.number} 正文`, text: item.body },
    ...(item.comments || []).map(comment => ({ label: `评论 #${comment.id}`, text: comment.body })),
    ...(item.linkedIssues || []).map(issue => ({ label: `关联 Issue #${issue.number}`, text: issue.body })),
  ];
}
export function verificationSourceFingerprint(item: GitItem) {
  return verificationHash({ number: item.number, title: item.title, body: item.body, head: item.headSha, base: item.baseSha,
    linkedIssues: (item.linkedIssues || []).map(({ number, body }) => ({ number, body })) });
}

export function verificationSourceMatches(item: GitItem, context: VerificationContext, pinned?: GitItem) {
  const current = sources(item), fingerprint = verificationSourceFingerprint(item);
  const matchesLegacy = pinned && verificationHash({ number: pinned.number, updatedAt: pinned.updatedAt, head: pinned.headSha, base: pinned.baseSha, sources: sources(pinned) }) === context.sourceFingerprint && verificationSourceFingerprint(pinned) === fingerprint;
  return (fingerprint === context.sourceFingerprint || Boolean(matchesLegacy)) && context.requirements.every(requirement =>
    current.some(source => source.label === requirement.source && source.text?.includes(requirement.quote)));
}

export function prepareMaintenanceVerification(input: { task: MaintenanceTask; patch: AgentArtifact; item: GitItem; plan: unknown; requirements: unknown; policyRevision: number }) {
  const { task, patch, item } = input;
  const plan = validateReproductionPlan(input.plan);
  if (!task.commitSha || !patch.files?.length || patch.superseded) throw new Error('请先准备当前版本的补丁。');
  if (plan.mode !== 'test' || plan.oracle.type !== 'all-steps-pass' || [...plan.setup, ...plan.steps].some(step => step.type === 'create-file' || step.background)) throw new Error('对照验证需要无后台进程、无额外写文件的测试计划。');
  if (plan.steps.some(step => step.type !== 'run-test' || !step.command)) throw new Error('对照计划需要独立的 run-test 步骤。');
  const language = verificationLanguage(plan.steps.map(step => step.command!));
  plan.environment.language = language;
  if (plan.steps.some(step => commandTokens(step.command!).some(token => /^(?:--(?:collect-only|override-ini|ignore(?:-glob)?|deselect|confcutdir|noconftest|passWithNoTests|exclude|config|only|test-only)(?:=|$)|-[oc])/.test(token)))) throw new Error('对照命令不允许覆盖测试配置或忽略用例。');
  if (patch.files.some(file => dependencyPath.test(file.path))) throw new Error('对照暂不支持修改依赖清单，请下载补丁后另行验证依赖变化。');
  if (patch.files.some(file => /(^|\/)(?:pytest\.ini|setup\.cfg|tox\.ini|(?:vitest|jest)\.config\.[^/]+|tsconfig(?:\.[^/]+)?\.json)$|(^|\/)(?:\.repocare-python|node_modules|\.git|\.pytest_cache)(?:\/|$)/.test(file.path))) throw new Error('对照不允许修改执行配置、依赖目录或版本控制目录。');
  const rawRequirements = verificationRequirementsSchema.parse(input.requirements);
  const targets = rawRequirements.map(requirement => requirementTarget(requirement.command));
  const prefix = plan.workingDirectory && plan.workingDirectory !== '.' ? plan.workingDirectory + '/' : '';
  const explicitTests = new Set(targets.flatMap(target => target.paths.map(path => repositoryPath(prefix + repositoryPath(path.replace(/^\.\//, ''))))));
  const isShared = (file: AgentPatchFile) => testPath(file.path) || explicitTests.has(file.path);
  const shared = patch.files.filter(isShared);
  const production = patch.files.filter(file => !isShared(file));
  if (!production.length) throw new Error('补丁只有测试改动，不能形成生产代码改进对照。');
  patch.files.forEach(file => repositoryPath(file.path));
  const requirements: VerificationRequirement[] = rawRequirements.map((requirement, index) => {
    const source = sources(item).find(source => source.text?.includes(requirement.quote));
    if (!source) throw new Error(`需求 ${index + 1} 的引用未匹配当前问题或关联 Issue 原文。`);
    if (!plan.steps.some(step => step.command === requirement.command)) throw new Error(`需求 ${index + 1} 的测试命令不在验证计划中。`);
    if (requirement.changedPaths.some(path => !production.some(file => file.path === path))) throw new Error(`需求 ${index + 1} 的改动路径不在生产补丁中。`);
    return { ...requirement, source: source.label, id: `R${index + 1}-${verificationHash(requirement).slice(0, 10)}` };
  });
  if (new Set(requirements.map(requirement => requirement.quote)).size !== requirements.length) throw new Error('请合并重复的需求原文。');
  const writes = (files: AgentPatchFile[]): ReproductionStep[] => files.map(file => ({ type: 'create-file', path: file.path, content: file.after }));
  const baseline = validateReproductionPlan({ ...plan, setup: [...writes(shared), ...plan.setup] });
  const patched = validateReproductionPlan({ ...plan, setup: [...writes(shared), ...writes(production), ...plan.setup] });
  const baseSha = task.kind === 'pr' ? item.baseSha : task.commitSha;
  if (!baseSha || !/^[a-f0-9]{40}$/i.test(baseSha)) throw new Error('无法固定对照的原始版本。');
  const regressionCommands = plan.steps.map(step => step.command!).filter(command => !requirements.some(requirement => requirement.command === command));
  const ecosystem = language === 'Python' ? 'python' as const : 'node' as const;
  const framework = targets.every(target => target.framework === targets[0].framework) ? targets[0].framework : undefined;
  const inputs = { ecosystem, framework, baseSha, headSha: task.kind === 'pr' ? item.headSha : undefined, patchId: patch.id, productionHash: verificationHash(production), sharedTestsHash: verificationHash(shared), planHash: verificationHash(baseline), patchedPlanHash: verificationHash(patched), policyRevision: input.policyRevision, sourceUpdatedAt: task.sourceUpdatedAt!, sourceFingerprint: verificationSourceFingerprint(item), requirements, sharedTestPaths: shared.map(file => file.path), regressionCommands };
  const verification: VerificationContext = { ...inputs, pairId: randomUUID(), fingerprint: verificationHash(inputs) };
  return { baseline, patched, verification };
}

/** Read every changed file at pinned revisions; partial PRs cannot become execution claims. */
export async function pullVerificationFiles(owner: string, repoUrl: string, item: GitItem, signal?: AbortSignal, pinnedRead?: (path: string, sha: string) => Promise<{ content: string }>): Promise<AgentPatchFile[]> {
  if (!item.baseSha || !item.headSha || !item.files?.length || item.filesTruncated || item.files.length > 4 || item.totalChangedFiles !== item.files.length) throw new Error('PR 对照当前限完整可读且至多四个文件的改动；大 PR 请继续使用证据审查。');
  const files: AgentPatchFile[] = [];
  for (const file of item.files) {
    repositoryPath(file.path);
    if (!['modified', 'added'].includes(file.status)) throw new Error('PR 对照暂不支持删除、重命名或二进制文件。');
    const read = async (sha: string) => {
      if (pinnedRead) {
        const { content } = await pinnedRead(file.path, sha);
        if (Buffer.byteLength(content) > 120000) throw new Error('PR 对照文件超过 120KB。');
        assertReadableSource(content);
        return content;
      }
      const raw = await githubApi(owner, `${repoPath(repoUrl)}/contents/${file.path.split('/').map(encodeURIComponent).join('/')}?ref=${sha}`, { signal });
      if (raw.type !== 'file' || raw.encoding !== 'base64' || raw.size > 120000) throw new Error('PR 对照文件必须是至多 120KB 的普通文本。');
      const bytes = Buffer.from(raw.content, 'base64');
      if (bytes.length !== raw.size || bytes.length > 120000) throw new Error('PR 文件大小与元数据不符。');
      const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      assertReadableSource(content);
      return content;
    };
    files.push({ path: file.path, before: file.status === 'added' ? '' : await read(item.baseSha), after: await read(item.headSha), created: file.status === 'added' });
  }
  return files;
}
