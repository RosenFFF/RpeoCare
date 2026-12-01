import { NextRequest } from 'next/server';
import { z } from 'zod';
import { ensureSameOrigin, errorResponse, jsonResponse, ownerOrNew, session, smallJson } from '@/server/audit/http';
import { authenticateCliBearer } from '@/server/cli/store';
import {
  BUILTIN_MCP_TOOLS,
  deleteExternalMcpServer,
  executeBuiltinMcpTool,
  handleMcpJsonRpc,
  listExternalMcpServers,
  listExternalMcpCalls,
  probeExternalMcpServer,
  saveExternalMcpServer,
} from '@/server/mcp/registry';

export const runtime = 'nodejs';

/**
 * GET /api/mcp
 * 返回内置标准 MCP 工具清单、外部已配置 MCP Server 列表以及接入示例。
 * 支持浏览器 Cookie 会话或 Authorization: Bearer rc_cli_... 令牌鉴权。
 */
export async function GET(request: NextRequest) {
  const authHeader = request.headers.get('authorization');
  let owner: string | undefined;
  if (authHeader) {
    const cliAuth = authenticateCliBearer(authHeader);
    if (!cliAuth) {
      return errorResponse('CLI 访问令牌无效、已过期或已吊销。', 401);
    }
    if (!cliAuth.token.scopes.includes('read')) {
      return errorResponse('当前 CLI 令牌缺少 read 权限。', 403);
    }
    owner = cliAuth.owner;
  } else {
    owner = session(request);
  }
  const servers = owner ? listExternalMcpServers(owner) : [];
  return jsonResponse({
    protocol: 'MCP JSON-RPC 2.0 (2025-03-26)',
    endpoint: '/api/mcp',
    builtinTools: BUILTIN_MCP_TOOLS,
    externalServers: servers,
    recentExternalCalls: owner ? listExternalMcpCalls(owner) : [],
  });
}

/**
 * POST /api/mcp
 * 同时支持：
 * 1. 标准 MCP JSON-RPC 2.0 调用（initialize / tools/list / tools/call，支持 CLI Bearer 鉴权免 Origin）
 * 2. 工作台管理动作（action: register | remove | probe | invoke-builtin）
 */
export async function POST(request: NextRequest) {
  try {
    const authHeader = request.headers.get('authorization');
    let owner: string;
    let isBearerAuth = false;
    let cliScopes: string[] = [];

    if (authHeader) {
      const cliAuth = authenticateCliBearer(authHeader);
      if (!cliAuth) {
        return errorResponse('CLI 访问令牌无效、已过期或已吊销。', 401);
      }
      owner = cliAuth.owner;
      cliScopes = cliAuth.token.scopes;
      isBearerAuth = true;
    } else {
      ensureSameOrigin(request);
      owner = ownerOrNew(request);
    }

    const body = await smallJson(request, 256_000) as Record<string, unknown>;
    const respond = (payload: unknown, status = 200) =>
      jsonResponse(payload, status, isBearerAuth ? undefined : owner, request);

    // 标准 JSON-RPC 2.0 协议请求（允许外部 MCP 客户端或持 Bearer 令牌的终端访问）
    if (body && body.jsonrpc === '2.0' && typeof body.method === 'string') {
      if (isBearerAuth && !cliScopes.includes('read')) {
        return errorResponse('当前 CLI 令牌缺少 read 权限。', 403);
      }
      const rpcSchema = z.object({
        jsonrpc: z.literal('2.0'),
        id: z.union([z.string(), z.number()]).default(1),
        method: z.string().min(1).max(64),
        params: z.record(z.string(), z.unknown()).optional(),
      });
      const parsed = rpcSchema.safeParse(body);
      if (!parsed.success) return errorResponse('MCP JSON-RPC 请求格式无效。');
      const result = await handleMcpJsonRpc(owner, parsed.data, request.signal);
      return respond(result);
    }

    const action = typeof body?.action === 'string' ? body.action : '';

    if (action === 'register' || action === 'probe' || action === 'remove') {
      if (isBearerAuth && !cliScopes.includes('sync')) {
        return errorResponse('当前 CLI 令牌仅具只读权限（read），无法修改外部 MCP Server 配置。', 403);
      }
    } else if (isBearerAuth && !cliScopes.includes('read')) {
      return errorResponse('当前 CLI 令牌缺少 read 权限。', 403);
    }

    if (action === 'register') {
      const parsed = z.object({
        id: z.string().optional(),
        name: z.string().trim().min(1).max(60),
        endpointUrl: z.string().trim().min(1).max(300),
        enabled: z.boolean().optional(),
      }).safeParse(body);
      if (!parsed.success) return errorResponse('请填写合法的 MCP Server 名称和地址。');
      const server = saveExternalMcpServer(owner, parsed.data);
      return respond({ server, externalServers: listExternalMcpServers(owner) });
    }

    if (action === 'probe') {
      const id = z.string().min(1).parse(body.id);
      const server = await probeExternalMcpServer(owner, id, request.signal);
      return respond({ server, externalServers: listExternalMcpServers(owner) });
    }

    if (action === 'remove') {
      const id = z.string().min(1).parse(body.id);
      deleteExternalMcpServer(owner, id);
      return respond({ externalServers: listExternalMcpServers(owner) });
    }

    if (action === 'invoke-builtin') {
      const parsed = z.object({
        toolName: z.string().min(1).max(64),
        args: z.record(z.string(), z.unknown()).default({}),
        zone: z.enum(['local', 'remote']).optional(),
      }).safeParse(body);
      if (!parsed.success) return errorResponse('工具调用参数无效。');
      const outcome = await executeBuiltinMcpTool({
        owner,
        zone: parsed.data.zone,
        toolName: parsed.data.toolName,
        args: parsed.data.args,
        signal: request.signal,
      });
      return respond(outcome);
    }

    return errorResponse('未识别的 MCP 操作。');
  } catch (error) {
    const message = error instanceof Error ? error.message : 'MCP 请求处理失败。';
    if (message === '请先登录账户。') return errorResponse(message, 401);
    return errorResponse(message);
  }
}
