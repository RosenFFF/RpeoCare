import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import type { Context, SimpleStreamOptions } from '@mariozechner/pi-ai';
import type { StudioStreamEvent } from '@/contracts/studio';
import {
  applySessionCookie,
  ensureSameOrigin,
  errorResponse,
  jsonResponse,
  session,
  smallJson,
} from '@/server/audit/http';
import { modelForConnection, withModelTransport } from '@/server/models/adapter';
import { selectedConnection } from '@/server/models/run-config';
import { buildOrGetRagIndex } from '@/server/rag/engine';
import { findSampleProjectById, saveLocalWorkspaceFiles } from '@/server/studio/sample-projects';
import { recordUsage, saveProject, workbenchTransaction } from '@/server/workbench/store';

export const runtime = 'nodejs';

const connectSampleSchema = z.object({
  action: z.literal('connect-sample'),
  sampleId: z.string().trim().min(1).max(64).default('nextjs-taskhub'),
});

const freeChatSchema = z.object({
  action: z.literal('free-chat').optional(),
  prompt: z.string().trim().min(1).max(4000),
  posture: z.enum(['chat', 'brainstorm', 'review', 'architecture', 'unit-tests']).default('brainstorm'),
  zone: z.enum(['local', 'remote']).optional(),
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().max(8000),
      }),
    )
    .max(10)
    .optional(),
});

const DESKTOP_ADVISOR_SYSTEM_PROMPT = `你是 **RepoCare Desktop 智能体（瓷核小智）**，服务于 RepoCare（证据驱动的开源维护助手）桌面工作台。

## 你的角色与核心能力
1. **开源架构与灵感共创搭档**：当用户探讨新项目创意、开源社区治理、架构重构、测试策略或产品打磨时，给出结构清晰、务实可落地的方案（痛点切入 → 核心机制 → 验证护栏 → 最小可行落地方案）。
2. **三端同核引导**：用户可随时在桌面端点击「导入本地 Git 仓库」或「连接 GitHub 仓库」，开启混合 Codebase RAG 源码检索、八项治理体检、3D 项目维护地图、Issue 复现及双版同测试对照验证，也可在任意终端输入 \`repocare\` 免密联动当前桌面会话。
3. **工程诚实红线**：未经真实运行器执行验证前，严禁将任何代码建议标称为“已通过验证（Verified）”；所有代码片段均作为待审阅草稿供维护者决策。
4. **语言风格**：全程使用温润、清晰、严谨的简体中文回答，保留标准技术术语与代码标识符。`;

function buildOfflineFreeReply(prompt: string, posture: string): string {
  const clean = prompt.trim();
  if (/^(你好|嗨|hi|hello|在吗|你是谁|介绍下自己|你能做什么)[!！?？。.~～]*$/i.test(clean)) {
    return [
      '你好！欢迎来到 **RepoCare Desktop**。',
      '',
      '你可以在这里像日常对话一样与我探讨架构设计、构思开源项目新特性，或者直接照料本机与远端代码仓库：',
      '',
      '- **连接代码仓库**：点击输入框下方的 **「导入本地仓库」**（直接选择本机任意 Git 目录），即可建立混合 RAG 源码索引与八项治理体检快照。',
      '- **生成可审阅产物（Artifacts）**：连接仓库后，让我梳理模块架构、提取 API 契约、排查安全边界或补充单元测试，右侧会自动展开独立画板供你预览并一键存入 **「草稿与交付」** 中心。',
      '- **终端无缝协同**：保持桌面端运行，在任意终端输入 `repocare` 即可零配置免密共享当前会话。',
    ].join('\n');
  }

  if (posture === 'architecture' || /架构|模块|分层|重构|解耦|接口|设计/i.test(clean)) {
    return [
      `围绕「**${clean.slice(0, 56)}${clean.length > 56 ? '…' : ''}**」，建议按以下三层工程边界推进架构设计：`,
      '',
      '### 1. 契约先行与单向依赖边界',
      '- 将前后端与 CLI 共享的数据结构、状态机枚举统一收敛至独立的 `contracts` 层，确保客户端渲染层不直接耦合服务端存储或子进程实现。',
      '- 对外部仓库输入、Issue 文本及模型返回结果实施统一的 Schema 校验（如 `zod`），在边界处完成消毒与归一化。',
      '',
      '### 2. 可验证执行回路与故障隔离',
      '- 将耗时任务（全仓扫描、沙箱测试、多轮智能体推理）放入带心跳与超时控制的后台 Worker 队列，前端通过流式事件（SSE）消费实时进度。',
      '- 涉及候选补丁生成时，配套设计 **原版 vs 补丁版双版同测试对照**，防止修好局部问题却破坏既有公共契约。',
      '',
      '### 3. 下一步落地建议',
      '- 点击下方 **「导入本地仓库」** 或 **「载入演练工程」** 挂载具体代码后，我可以直接为你提取该工程的真实依赖拓扑图（Mermaid）与高耦合热点文件。',
    ].join('\n');
  }

  return [
    `针对你的想法「**${clean.slice(0, 60)}${clean.length > 60 ? '…' : ''}**」，为你整理三个兼具产品辨识度与工程可行性的切入方向：`,
    '',
    '1. **证据优先的变更影响面预演（Blast Radius Preview）**',
    '   - **核心痛点**：评审代码或构思新模块时，很难一眼看清改动会波及哪些上游路由与下游测试。',
    '   - **落地方案**：结合静态 AST 导入图谱计算 1-Hop / 2-Hop 受影响模块，在桌面端右侧画板生成可读的影响清单与必测断言建议。',
    '',
    '2. **反例驱动的回归护栏（Counterexample Guardrail）**',
    '   - **核心痛点**：大模型生成的修复代码容易“只顾通过目标报错，忽略原有边界行为”。',
    '   - **落地方案**：将历史踩坑用例沉淀为最小回归测试集，每次生成草稿补丁后同时比对基线与新补丁测试结果，出现退化自动拦截发布。',
    '',
    '3. **桌面画板 × 终端 TUI 双栖工作流**',
    '   - **核心痛点**：编码时习惯留在终端，而审阅架构图、多文件 Diff 与 3D 态势时桌面端更直观。',
    '   - **落地方案**：通过本机 `0600` 动态桥接文件共享同一工作区，终端负责极速扫描与提问，桌面端负责可视化复核与受控草稿交付。',
    '',
    '> 提示：当前运行在内置离线顾问模式（无需 API Key 即可体验）；你也可以前往 **「工作区设置」** 接入自定义大模型，或直接导入本地 Git 仓库开启源码级检索问答。',
  ].join('\n');
}

export async function POST(request: NextRequest) {
  try {
    ensureSameOrigin(request);
    const rawBody = (await smallJson(request, 120_000)) as Record<string, unknown>;
    const existingOwner = session(request);
    if (!existingOwner && process.env.REPOCARE_REQUIRE_LOGIN === 'true') {
      return errorResponse('请先登录工作区账户。', 401);
    }
    const owner = existingOwner ?? randomUUID();

    // 动作 1：一键载入内置示例仓库（方便用户在桌面主舞台秒级体验完整 RAG 与 Artifact 画板）
    if (rawBody?.action === 'connect-sample') {
      const parsed = connectSampleSchema.safeParse(rawBody);
      if (!parsed.success) return errorResponse('示例项目参数无效。');
      const sample = findSampleProjectById(parsed.data.sampleId);
      if (!sample) return errorResponse('未找到指定的内置示例项目。', 404);

      const project = {
        repoUrl: sample.descriptor.repoUrl,
        fullName: sample.descriptor.fullName,
        branch: sample.descriptor.branch,
        sourceKind: 'local' as const,
        connectedRepoUrl: sample.descriptor.repoUrl,
        sourceSha: sample.descriptor.sha,
      };
      // 写入演练工程快照且绝不清除已挂载的本机 local_workspaces。
      const saved = workbenchTransaction(() => {
        const next = saveProject(owner, project);
        saveLocalWorkspaceFiles(owner, sample.descriptor.repoUrl, sample.descriptor.sha, sample.files, sample.descriptor.branch);
        saveLocalWorkspaceFiles(owner, sample.descriptor.repoUrl, sample.descriptor.sha, sample.files, sample.descriptor.branch, 'remote');
        return next;
      });
      const { summary } = buildOrGetRagIndex({
        owner,
        repoUrl: sample.descriptor.repoUrl,
        fullName: sample.descriptor.fullName,
        commitSha: sample.descriptor.sha,
        files: sample.files,
      });
      return jsonResponse({ project: saved, ragIndex: summary }, 200, owner, request);
    }

    // 动作 2：尚未连接仓库或自由灵感模式下的标准 SSE 流式对话
    const parsed = freeChatSchema.safeParse(rawBody);
    if (!parsed.success) {
      return errorResponse('请输入有效的对话内容。');
    }

    const { prompt, posture, history = [] } = parsed.data;
    const connection = selectedConnection(owner);
    const encoder = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: StudioStreamEvent) => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        };
        const started = Date.now();

        try {
          send({
            type: 'stage',
            stage: 'planning',
            label: '正在梳理对话意图与架构脉络…',
          });
          send({
            type: 'agent_step',
            step: {
              id: 'step-intent',
              turn: 1,
              kind: 'plan',
              title: posture === 'brainstorm' ? '启动开源架构与灵感共创回路' : '解析研发咨询上下文',
              status: 'completed',
              durationMs: 18,
              timestamp: new Date().toISOString(),
            },
          });

          if (connection) {
            try {
              const model = await modelForConnection(connection);
              const { streamSimple } = await import('@mariozechner/pi-ai');
              send({
                type: 'stage',
                stage: 'llm-streaming',
                label: `正在通过 ${connection.modelId} 流式生成…`,
              });

              const ctx: Context = {
                systemPrompt: DESKTOP_ADVISOR_SYSTEM_PROMPT,
                messages: [
                  ...history.slice(-8).map((item, idx) => ({
                    role: item.role as 'user' | 'assistant',
                    content: item.content,
                    timestamp: Date.now() - (10 - idx) * 1000,
                    ...(item.role === 'assistant'
                      ? {
                          api: model.api,
                          provider: model.provider,
                          model: model.id,
                          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                          stopReason: 'stop' as const,
                        }
                      : {}),
                  })),
                  { role: 'user', content: prompt, timestamp: Date.now() },
                ] as Context['messages'],
              };

              const options: SimpleStreamOptions = {
                apiKey: connection.apiKey || 'local',
                signal: request.signal,
                maxTokens: Math.min(2048, connection.maxTokens ?? 2048),
                timeoutMs: 45_000,
                maxRetries: 0,
                cacheRetention: 'none',
                transport: 'sse',
              };

              const eventStream = withModelTransport(model, () => streamSimple(model, ctx, options));
              let streamedAny = false;
              for await (const ev of eventStream) {
                if (ev.type === 'thinking_delta' && ev.delta) {
                  send({ type: 'thinking', text: ev.delta });
                } else if (ev.type === 'text_delta' && ev.delta) {
                  streamedAny = true;
                  send({ type: 'delta', text: ev.delta });
                }
              }
              const finalMsg = await eventStream.result();
              if (finalMsg.stopReason === 'error' || finalMsg.stopReason === 'aborted' || finalMsg.errorMessage) {
                throw new Error(finalMsg.errorMessage || '云端大模型请求失败');
              }
              if (!streamedAny) {
                const fallbackText = finalMsg.content
                  .filter((part) => part.type === 'text')
                  .map((part) => part.text)
                  .join('');
                if (fallbackText) {
                  streamedAny = true;
                  send({ type: 'delta', text: fallbackText });
                }
              }
              if (!streamedAny) {
                throw new Error('云端大模型未返回有效内容');
              }
              const inTok = finalMsg.usage?.input ?? 0;
              const outTok = finalMsg.usage?.output ?? 0;
              recordUsage(owner, 'desktop-chat', inTok, outTok, false);
              send({
                type: 'done',
                mode: 'llm',
                modelLabel: `${connection.name} · ${connection.modelId}`,
                durationMs: Date.now() - started,
                usage: { inputTokens: inTok, outputTokens: outTok },
              });
              return;
            } catch (cloudError) {
              recordUsage(owner, 'desktop-chat', 0, 0, true);
              // 云端连接异常时先通过 stage 事件告知用户已切换至本地确定性引擎，再平滑降级至内置离线顾问
              const reason = cloudError instanceof Error && cloudError.message
                ? cloudError.message.slice(0, 120)
                : '云端大模型连接超时或响应异常';
              send({
                type: 'stage',
                stage: 'planning',
                label: '云端模型暂不可用，已切换本地确定性引擎…',
                detail: reason,
              });
            }
          }

          send({
            type: 'stage',
            stage: 'llm-streaming',
            label: '正在通过本地顾问引擎组织方案…',
          });
          const reply = buildOfflineFreeReply(prompt, posture);
          const paragraphs = reply.split('\n');
          for (let i = 0; i < paragraphs.length; i++) {
            const chunk = (i === 0 ? '' : '\n') + paragraphs[i];
            send({ type: 'delta', text: chunk });
          }
          send({
            type: 'done',
            mode: 'local-engine',
            modelLabel: 'RepoCare 本地顾问内核',
            durationMs: Date.now() - started,
          });
        } catch (error) {
          send({
            type: 'error',
            message: error instanceof Error ? error.message : '对话响应中断，请重试。',
          });
        } finally {
          controller.close();
        }
      },
    });

    const response = new NextResponse(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });
    return applySessionCookie(response, owner, request);
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '无法处理对话请求。');
  }
}
