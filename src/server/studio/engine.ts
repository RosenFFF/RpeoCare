import type { ImageContent } from '@mariozechner/pi-ai';
import type {
  ExtractedApiEndpoint,
  StudioArtifact,
  StudioImageAttachment,
  StudioProjectFile,
  StudioStreamEvent,
  StudioTaskMode,
} from '../../contracts/studio';
import { selectedConnection } from '../models/run-config';
import { getStudioProject } from '../workbench/store';
import {
  analyzeModuleArchitecture,
  buildOpenApiYaml,
  extractApiEndpoints,
  generateTestBlueprint,
} from './analyzers';
import { runPiStudioAgent } from './pi-studio-agent';
import { resolveProjectFiles } from './sample-projects';
import { buildSecurityPatchedFile, runSecurityGuard } from './security-guard';

/**
 * AI 代码开发辅助工作台（RepoCare CodeStudio）流式核心引擎：
 * 基于 @mariozechner/pi-agent-core 多轮自主工具决策循环，串联：
 * Planning -> Codebase RAG -> pi-Agent 多轮工具与沙箱实测 -> 流式输出 -> 安全护栏核验 -> 交付产物生成。
 */

export interface StudioStreamRequest {
  owner: string;
  mode: StudioTaskMode;
  prompt: string;
  selectedPath?: string;
  codeSnippet?: string;
  image?: StudioImageAttachment;
  preferLocalEngine?: boolean;
  forceLocalEngine?: boolean;
  zone?: 'local' | 'remote';
  history?: { role: 'user' | 'assistant'; content: string }[];
}

function parseImageAttachment(image?: StudioImageAttachment): ImageContent | null {
  if (!image) return null;
  if (image.sizeBytes > 4 * 1024 * 1024) {
    throw new Error('图片附件超过 4MB 上限，请压缩后再试。');
  }
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(image.dataUrl.trim());
  if (!match) {
    throw new Error('仅支持 PNG、JPEG、WEBP Base64 图像格式。');
  }
  return {
    type: 'image',
    mimeType: match[1],
    data: match[2],
  };
}

function defaultPromptForMode(mode: StudioTaskMode, selectedPath?: string): string {
  switch (mode) {
    case 'architecture':
      return '分析当前代码库模块分层、依赖热点与解耦重构方案。';
    case 'api-docs':
      return '提取后端路由契约、入参校验规则并生成 OpenAPI 3.0 规范。';
    case 'unit-tests':
      return `为 ${selectedPath || '核心业务模块'} 执行沙箱断言并生成覆盖契约、空值与安全边界的单元测试。`;
    case 'code-review':
      return `审查 ${selectedPath || '当前工程代码'} 的安全漏洞与边界隐患，给出热修复补丁。`;
    default:
      return '结合代码库切片精准回答研发问题。';
  }
}

export async function runStudioStream(
  input: StudioStreamRequest,
  emit: (event: StudioStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const started = Date.now();
  const project = getStudioProject(input.owner, input.zone);
  if (!project) throw new Error('请先连接项目。');
  const { repoUrl, fullName } = project;
  const resolved = await resolveProjectFiles(input.owner, repoUrl, project.branch || 'main', signal, input.zone);
  if (!resolved.files.length) throw new Error('未读取到源码，请检查仓库权限后重试。');
  const userPrompt = input.prompt.trim() || defaultPromptForMode(input.mode, input.selectedPath);
  const parsedImage = parseImageAttachment(input.image);

  // 1. Planning 阶段启动
  emit({
    type: 'stage',
    stage: 'planning',
    label: '任务规划',
    detail: `正在为「${fullName}」启动 pi-Agent (${input.mode}) 多轮工具决策回路…`,
  });

  const explicitSelectedFile = input.selectedPath
    ? resolved.files.find((f) => f.path === input.selectedPath)
    : undefined;
  const targetFile =
    explicitSelectedFile ||
    resolved.files.find((f) => f.language === 'typescript' || f.language === 'python') ||
    resolved.files[0];

  const useLocalOnly = Boolean(input.preferLocalEngine || input.forceLocalEngine);
  const connection = !useLocalOnly ? selectedConnection(input.owner) : null;

  // 2. 启动 pi-Agent 多轮自主工具循环（涵盖 rag-retrieval -> mcp-tools -> llm-streaming 阶段与 agent_step / agent_summary）
  const agentOutcome = await runPiStudioAgent(
    {
      owner: input.owner,
      mode: input.mode,
      userPrompt,
      fullName,
      repoUrl,
      branch: resolved.branch,
      commitSha: resolved.commitSha,
      sourceKind: resolved.sourceKind,
      zone: input.zone,
      files: resolved.files,
      targetFile,
      selectedPath: input.selectedPath,
      codeSnippet: input.codeSnippet,
      image: input.image,
      parsedImage,
      history: input.history,
      connection,
      preferLocalEngine: useLocalOnly,
      startedAt: started,
    },
    emit,
    signal,
  );

  // 3. AI 安全护栏扫描与引用路径真实性核验
  emit({
    type: 'stage',
    stage: 'security-guard',
    label: 'AI 安全与引用核验',
    detail: '正在扫描高危代码模式并核验源码路径引用真实率…',
  });

  const ragHitPaths = agentOutcome.collected.ragTrace?.hits.map((hit) => hit.filePath) ?? [];
  const reviewCandidatePaths = new Set<string>([
    ...(explicitSelectedFile ? [explicitSelectedFile.path] : targetFile ? [targetFile.path] : []),
    ...ragHitPaths,
  ]);
  const reviewSourceContext =
    input.mode === 'code-review'
      ? input.codeSnippet?.trim() ||
        resolved.files
          .filter((f) => reviewCandidatePaths.has(f.path))
          .map((f) => f.content)
          .filter(Boolean)
          .join('\n')
      : '';
  const securityReport = runSecurityGuard(
    `${agentOutcome.fullOutput}\n${input.codeSnippet || ''}\n${reviewSourceContext}`,
    resolved.files,
  );
  emit({ type: 'security', report: securityReport });

  // 4. 构建可一键保存至草稿中心或热修复的结构化交付产物
  const endpoints = agentOutcome.collected.endpoints || extractApiEndpoints(resolved.files);
  const arch =
    agentOutcome.collected.architecture || analyzeModuleArchitecture(resolved.files, fullName, endpoints);
  const blueprint = targetFile ? generateTestBlueprint(targetFile) : null;

  const artifact = buildArtifactFromOutput({
    mode: input.mode,
    fullName,
    content: agentOutcome.fullOutput,
    selectedFile: explicitSelectedFile,
    targetFile,
    ragHitPaths,
    files: resolved.files,
    endpoints,
    arch,
    blueprint,
  });
  emit({ type: 'artifact', artifact });

  // 5. 完成闭环事件
  const totalDurationMs = Date.now() - started;
  emit({
    type: 'stage',
    stage: 'completed',
    label: '已完成',
    detail: `pi-Agent ${agentOutcome.summary.turns} 轮决策 · ${agentOutcome.summary.toolCalls} 次工具调用 · 耗时 ${totalDurationMs}ms`,
  });
  emit({
    type: 'done',
    mode: agentOutcome.engineMode,
    modelLabel: agentOutcome.modelLabel,
    durationMs: totalDurationMs,
    usage: agentOutcome.usageStats,
  });
}

function buildArtifactFromOutput(params: {
  mode: StudioTaskMode;
  fullName: string;
  content: string;
  selectedFile: StudioProjectFile | undefined;
  targetFile: StudioProjectFile | undefined;
  ragHitPaths: string[];
  files: StudioProjectFile[];
  endpoints: ExtractedApiEndpoint[];
  arch: ReturnType<typeof analyzeModuleArchitecture>;
  blueprint: ReturnType<typeof generateTestBlueprint> | null;
}): StudioArtifact {
  const { mode, fullName, content, selectedFile, targetFile, ragHitPaths, files, endpoints, arch, blueprint } = params;
  const mermaidMatch = content.match(/```mermaid\s*\n([\s\S]*?)```/);

  if (mode === 'architecture') {
    const mermaidCode = mermaidMatch ? mermaidMatch[1].trim() : arch.mermaidFlowchart;
    return {
      kind: 'architecture-doc',
      title: `${fullName} 架构设计文档`,
      targetPath: 'docs/ARCHITECTURE_GENERATED.md',
      language: 'markdown',
      content: mermaidMatch
        ? content
        : `${content}\n\n\`\`\`mermaid\n${arch.mermaidFlowchart}\n\`\`\`\n`,
      mermaidCode,
      mermaidSequence: arch.mermaidSequence,
      architectureSummary: {
        totalModules: arch.nodes.length,
        totalEdges: arch.edges.length,
        hotspots: arch.hotspots,
      },
    };
  }

  if (mode === 'api-docs') {
    const openapiYaml = buildOpenApiYaml(fullName, endpoints);
    return {
      kind: 'api-spec',
      title: `${fullName} API 接口规范文档`,
      targetPath: 'docs/API_SPEC.md',
      language: 'markdown',
      content: `${content}\n\n\`\`\`yaml\n${openapiYaml}\n\`\`\`\n`,
      endpoints,
      openapiYaml,
    };
  }

  if (mode === 'unit-tests') {
    const ext = targetFile?.language === 'python' ? 'py' : 'ts';
    const baseName = targetFile?.path.split('/').pop()?.replace(/\.[^.]+$/, '') || 'module';
    const codeMatch = content.match(/```(?:tsx|ts|typescript|jsx|js|javascript|py|python)\s*\r?\n([\s\S]*?)```/i);
    const testCode = codeMatch
      ? codeMatch[1].trim()
      : blueprint?.skeletonCode.trim() || content;
    return {
      kind: 'unit-test',
      title: `${baseName} 自动化单元测试`,
      targetPath: ext === 'py' ? `tests/test_${baseName}.py` : `tests/${baseName}.test.ts`,
      language: ext === 'py' ? 'python' : 'typescript',
      content: testCode,
      testTargets: blueprint?.targets || [],
    };
  }

  if (mode === 'code-review') {
    // 严格仅针对当前选中目标文件或本轮 RAG 命中的源码文件生成补丁，不遍历无关全仓文件
    const candidateFiles: StudioProjectFile[] = [];
    if (selectedFile) {
      candidateFiles.push(selectedFile);
    }
    for (const hitPath of ragHitPaths) {
      const hitFile = files.find((f) => f.path === hitPath);
      if (hitFile && !candidateFiles.some((c) => c.path === hitFile.path)) {
        candidateFiles.push(hitFile);
      }
    }
    if (!selectedFile && candidateFiles.length === 0 && targetFile) {
      candidateFiles.push(targetFile);
    }

    let patchCandidate: StudioProjectFile | undefined;
    let patchResult: { patchedContent: string; fixedRules: string[] } | null = null;
    for (const candidate of candidateFiles) {
      const check = buildSecurityPatchedFile(candidate);
      if (check.fixedRules.length > 0 && check.patchedContent !== candidate.content) {
        patchCandidate = candidate;
        patchResult = check;
        break;
      }
    }
    const hasRealPatch = Boolean(patchResult && patchResult.fixedRules.length > 0 && patchCandidate);

    return {
      kind: 'code-review',
      title:
        hasRealPatch && patchCandidate
          ? `修复 ${patchCandidate.path} 安全与边界隐患`
          : `${fullName} 代码审查与修复方案`,
      targetPath: hasRealPatch && patchCandidate ? patchCandidate.path : 'docs/CODE_REVIEW_NOTES.md',
      language:
        hasRealPatch && patchCandidate
          ? patchCandidate.language === 'python'
            ? 'python'
            : 'typescript'
          : 'markdown',
      content: hasRealPatch && patchResult ? patchResult.patchedContent : content,
      patchedCode: hasRealPatch && patchResult ? patchResult.patchedContent : undefined,
      originalCode: hasRealPatch && patchCandidate ? patchCandidate.content : undefined,
      patchedFilePath: hasRealPatch && patchCandidate ? patchCandidate.path : undefined,
      mermaidCode: mermaidMatch ? mermaidMatch[1].trim() : undefined,
    };
  }

  return {
    kind: 'patch-note',
    title: `${fullName} 开发辅助记录`,
    targetPath: 'docs/CODE_REVIEW_NOTES.md',
    language: 'markdown',
    content,
    mermaidCode: mermaidMatch ? mermaidMatch[1].trim() : undefined,
  };
}
