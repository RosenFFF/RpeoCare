import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { ensureSameOrigin, errorResponse, session, smallJson } from '@/server/audit/http';
import { getStudioProject } from '@/server/workbench/store';
import { runStudioStream } from '@/server/studio/engine';
import type { StudioStreamEvent } from '@/contracts/studio';

export const runtime = 'nodejs';

const streamInputSchema = z.object({
  mode: z.enum(['chat', 'architecture', 'api-docs', 'unit-tests', 'code-review']),
  prompt: z.string().max(4000).default(''),
  selectedPath: z.string().max(240).optional(),
  codeSnippet: z.string().max(24_000).optional(),
  preferLocalEngine: z.boolean().optional(),
  zone: z.enum(['local', 'remote']).optional(),
  image: z.object({
    name: z.string().max(120),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    dataUrl: z.string().max(6_000_000),
    sizeBytes: z.number().int().positive().max(4 * 1024 * 1024),
  }).optional(),
  history: z.array(z.object({
    role: z.enum(['user', 'assistant']),
    content: z.string().max(8000),
  })).max(10).optional(),
});

/**
 * POST /api/workbench/studio/stream
 * 建立标准 Server-Sent Events (SSE) 流式响应通道，实时推送 AI 规划、RAG 检索、MCP 工具调用、流式文本与安全扫描结果。
 */
export async function POST(request: NextRequest) {
  try {
    ensureSameOrigin(request);
    const owner = session(request);
    if (!owner) return errorResponse('请先连接项目。', 409);
    const parsed = streamInputSchema.safeParse(await smallJson(request, 6_500_000));
    if (!parsed.success) {
      return errorResponse('请求参数无效或附件超过限制。');
    }
    const queryZone = request.nextUrl.searchParams.get('zone');
    const zone = parsed.data.zone ?? (queryZone === 'local' || queryZone === 'remote' ? queryZone : undefined);
    if (!getStudioProject(owner, zone)) {
      return errorResponse('请先连接项目。', 409);
    }

    const encoder = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: StudioStreamEvent) => {
          const line = `data: ${JSON.stringify(event)}\n\n`;
          controller.enqueue(encoder.encode(line));
        };

        try {
          await runStudioStream(
            { owner, ...parsed.data, zone },
            send,
            request.signal,
          );
        } catch (error) {
          send({
            type: 'error',
            message: error instanceof Error ? error.message : '流式分析未完成，请稍后重试。',
          });
        } finally {
          controller.close();
        }
      },
    });

    return new NextResponse(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : '无法建立流式连接。');
  }
}
