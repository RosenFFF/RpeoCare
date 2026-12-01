import { cachedSchema } from '../audit/schema';
import { lookup } from 'node:dns';
import { Agent } from 'undici';
import { BlockList, isIP } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import type { McpInvocationRecord, McpJsonRpcRequest, McpServerConfig, McpToolDefinition } from '../../contracts/mcp';
import { getStudioProject, workbenchDb } from '../workbench/store';
import { resolveProjectFiles } from '../studio/sample-projects';
import { buildOrGetRagIndex, searchChunksHybrid } from '../rag/engine';
import { analyzeModuleArchitecture, extractApiEndpoints, generateTestBlueprint } from '../studio/analyzers';
import { runSecurityGuard } from '../studio/security-guard';

/**
 * 标准 MCP (Model Context Protocol) 工具注册表、JSON-RPC 2.0 处理器与外部 MCP Server 管理器。
 */

export const BUILTIN_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'rag_search_code',
    description: '在当前代码库快照上执行 BM25 + 向量余弦相似度混合检索，返回带有精确行号的 Top-K 源码切片。',
    category: 'rag',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '代码检索自然语言问题或符号关键词（支持中文研发意图词扩展）' },
        topK: { type: 'number', description: '返回切片数量，默认 5，最大 10' },
      },
      required: ['query'],
    },
  },
  {
    name: 'extract_api_endpoints',
    description: '静态解析工程内的 Next.js App Router / Express / FastAPI 路由文件，输出结构化接口清单与参数线索。',
    category: 'api-docs',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        pathFilter: { type: 'string', description: '可选文件路径关键字过滤，如 tasks 或 auth' },
      },
    },
  },
  {
    name: 'analyze_module_architecture',
    description: '分析代码模块分层与 Import 依赖边，生成合规的 Mermaid 系统架构图与请求时序图。',
    category: 'architecture',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        diagramType: { type: 'string', description: '期望返回的 Mermaid 图表类型', enum: ['flowchart', 'sequence', 'both'] },
      },
    },
  },
  {
    name: 'security_guardrail_scan',
    description: '对指定文件或代码文本执行硬编码密钥、SQL 拼接、DOM XSS、危险命令及路径幻觉校验。',
    category: 'security',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: '项目内待扫描文件路径（若不传则扫描全部源码或使用 content 参数）' },
        content: { type: 'string', description: '可直接传入待扫描代码正文' },
      },
    },
  },
  {
    name: 'generate_test_blueprint',
    description: '分析指定代码文件中的导出函数或 HTTP 处理器，抽取边界断言并生成自动化测试代码骨架。',
    category: 'testing',
    source: 'builtin',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: '项目内待生成测试的源文件路径' },
      },
      required: ['filePath'],
    },
  },
];

const ensureMcpTable = cachedSchema(workbenchDb, database => {
  database.exec(`
    CREATE TABLE IF NOT EXISTS mcp_servers (
      id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      state_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_external_calls (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, state_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS mcp_calls_owner ON mcp_external_calls(owner);
    CREATE INDEX IF NOT EXISTS mcp_servers_owner ON mcp_servers(owner);
  `);
});

const privateAddresses = new BlockList();
privateAddresses.addSubnet('0.0.0.0', 8);
privateAddresses.addSubnet('127.0.0.0', 8);
privateAddresses.addSubnet('100.64.0.0', 10);
privateAddresses.addAddress('::', 'ipv6');
privateAddresses.addAddress('::1', 'ipv6');
privateAddresses.addSubnet('10.0.0.0', 8);
privateAddresses.addSubnet('169.254.0.0', 16);
privateAddresses.addSubnet('172.16.0.0', 12);
privateAddresses.addSubnet('192.168.0.0', 16);
privateAddresses.addSubnet('fe80::', 10, 'ipv6');
privateAddresses.addSubnet('fc00::', 7, 'ipv6');

function allowsLocalMcpEndpoint(): boolean {
  if (process.env.REPOCARE_ALLOW_LOCAL_MCP === 'true') return true;
  if (process.env.REPOCARE_ALLOW_LOCAL_MCP === 'false') return false;
  if (process.env.NODE_ENV === 'test') return true;
  // 兼容直接执行 `tsx --test`（未显式设置 NODE_ENV 时 Node 原生测试运行器注入 NODE_TEST_CONTEXT）
  return Boolean(process.env.NODE_TEST_CONTEXT && !process.env.NODE_ENV);
}

export function validateMcpEndpointUrl(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new Error('MCP 服务地址不是有效的 URL。');
  }
  const allowLoopback = allowsLocalMcpEndpoint();
  const isLoopbackHost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (isLoopbackHost && !allowLoopback) {
    throw new Error('不允许连接本机回环 MCP 地址（仅测试环境或显式开启 REPOCARE_ALLOW_LOCAL_MCP=true 时允许）。');
  }
  const exemptLoopback = isLoopbackHost && allowLoopback;
  const address = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(address);
  if (!exemptLoopback && family && privateAddresses.check(address, family === 6 ? 'ipv6' : 'ipv4')) {
    throw new Error('不允许连接私有网络或链路本地地址。');
  }
  if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && exemptLoopback))) {
    throw new Error('外部 MCP Server 仅允许使用 HTTPS（本机测试允许 HTTP localhost/127.0.0.1）。');
  }
  return url.toString();
}

export function listExternalMcpServers(owner: string): McpServerConfig[] {
  const database = ensureMcpTable();
  const rows = database
    .prepare('SELECT state_json FROM mcp_servers WHERE owner = ? ORDER BY updated_at DESC')
    .all(owner) as { state_json: string }[];
  return rows.map((row) => JSON.parse(row.state_json) as McpServerConfig);
}

export function listExternalMcpCalls(owner: string): McpInvocationRecord[] {
  const rows = ensureMcpTable().prepare('SELECT state_json FROM mcp_external_calls WHERE owner = ? ORDER BY rowid DESC LIMIT 50').all(owner);
  return rows.map(row => JSON.parse(String(row.state_json)));
}

export function saveExternalMcpServer(
  owner: string,
  input: { id?: string; name: string; endpointUrl: string; enabled?: boolean },
): McpServerConfig {
  const endpointUrl = validateMcpEndpointUrl(input.endpointUrl);
  const name = input.name.trim().slice(0, 60);
  if (!name) throw new Error('请填写 MCP Server 名称。');
  const id = input.id || randomUUID();
  const existing = listExternalMcpServers(owner).find((item) => item.id === id);
  const discovery = existing?.endpointUrl === endpointUrl ? existing : undefined;
  const record: McpServerConfig = {
    id,
    name,
    endpointUrl,
    transport: 'streamable-http',
    enabled: input.enabled ?? existing?.enabled ?? true,
    lastCheckedAt: discovery?.lastCheckedAt,
    lastStatus: discovery?.lastStatus,
    lastMessage: discovery?.lastMessage,
    discoveredTools: discovery?.discoveredTools || [],
    toolDefinitions: discovery?.toolDefinitions,
  };
  const saved = ensureMcpTable()
    .prepare(
      `INSERT INTO mcp_servers (id, owner, state_json, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET state_json=excluded.state_json, updated_at=excluded.updated_at WHERE mcp_servers.owner = excluded.owner`,
    )
    .run(id, owner, JSON.stringify(record), new Date().toISOString());
  if (!saved.changes) throw new Error('该服务标识不可用。');
  return record;
}

export function deleteExternalMcpServer(owner: string, id: string) {
  ensureMcpTable().prepare('DELETE FROM mcp_servers WHERE id = ? AND owner = ?').run(id, owner);
}

const dispatcher = new Agent({ connect: {
  lookup(host, options, callback) {
    lookup(host, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, '', 0);
      const allowLoopback = allowsLocalMcpEndpoint();
      if (!addresses.length || addresses.some(({ address, family }) => (allowLoopback && host === 'localhost')
        ? !['::1', '127.0.0.1'].includes(address)
        : privateAddresses.check(address, family === 6 ? 'ipv6' : 'ipv4'))) {
        return callback(new Error('不允许连接该域名解析出的网络地址。'), '', 0);
      }
      const first = addresses[0];
      callback(null, options.all ? addresses : first.address, first.family);
    });
  },
} });

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function externalRpc(server: McpServerConfig, rpc: McpJsonRpcRequest, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(10_000);
  const options = { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    redirect: 'error' as const, dispatcher, body: JSON.stringify(rpc), signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
  const response = await fetch(validateMcpEndpointUrl(server.endpointUrl), options);
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('外部服务请求失败：HTTP ' + response.status);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 1_048_576) { await reader.cancel(); throw new Error('外部响应超过大小限制。'); }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const payload: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!object(payload) || payload.jsonrpc !== '2.0' || payload.id !== rpc.id) throw new Error('外部 JSON-RPC 响应格式或请求标识不匹配。');
  if (object(payload.error)) throw new Error('外部工具错误：' + String(payload.error.message ?? '未知错误').slice(0, 240));
  if (!object(payload.result)) throw new Error('外部响应缺少结果。');
  return payload.result;
}

/**
 * 探测并发现外部 Streamable HTTP MCP Server 的工具清单（执行真实 tools/list JSON-RPC 握手）。
 */
export async function probeExternalMcpServer(owner: string, id: string, signal?: AbortSignal): Promise<McpServerConfig> {
  const server = listExternalMcpServers(owner).find((item) => item.id === id);
  if (!server) throw new Error('未找到指定的 MCP Server 配置。');
  let nextStatus: 'ok' | 'error';
  let nextMessage: string;
  let toolDefinitions: NonNullable<McpServerConfig['toolDefinitions']> = [];
  try {
    const result = await externalRpc(server, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, signal);
    if (!Array.isArray(result.tools)) throw new Error('外部服务未返回工具列表。');
    if (result.tools.length > 512) throw new Error('单个服务的工具数量超过限制。');
    toolDefinitions = result.tools.map(tool => {
      if (!object(tool) || typeof tool.name !== 'string' || !tool.name || !object(tool.inputSchema)) throw new Error('外部工具声明格式无效。');
      return { name: tool.name, inputSchema: tool.inputSchema, description: typeof tool.description === 'string' ? tool.description : undefined };
    });
    nextStatus = 'ok';
    nextMessage = `已发现 ${toolDefinitions.length} 个标准 MCP 工具。`;
  } catch (error) {
    nextStatus = 'error';
    nextMessage = `连接失败：${error instanceof Error ? error.message : '无法访问 MCP 服务'}`;
  }

  const checkedAt = new Date().toISOString();
  const updated: McpServerConfig = {
    ...server,
    lastCheckedAt: checkedAt,
    lastStatus: nextStatus,
    lastMessage: nextMessage,
    discoveredTools: toolDefinitions.map(tool => tool.name),
    toolDefinitions,
  };
  const saved = ensureMcpTable()
    .prepare('UPDATE mcp_servers SET state_json = ?, updated_at = ? WHERE id = ? AND owner = ? AND state_json = ?')
    .run(JSON.stringify(updated), checkedAt, id, owner, JSON.stringify(server));
  if (!saved.changes) throw new Error('服务配置已变更，请重新探测。');
  return updated;
}

/**
 * 执行一次内置 MCP 工具并返回结构化结果与监控记录。
 */
export async function executeBuiltinMcpTool(input: {
  owner: string;
  toolName: string;
  args: Record<string, unknown>;
  zone?: 'local' | 'remote';
  signal?: AbortSignal;
}): Promise<{ data: unknown; record: McpInvocationRecord }> {
  const started = Date.now();
  const project = getStudioProject(input.owner, input.zone);
  if (!project) throw new Error('请先连接项目。');
  const { repoUrl, fullName } = project;
  const effectiveZone: 'local' | 'remote' = input.zone ?? (project.sourceKind === 'local' ? 'local' : 'remote');
  const resolved = await resolveProjectFiles(input.owner, repoUrl, project.branch || 'main', input.signal, effectiveZone);
  if (!resolved.files.length) throw new Error('未读取到源码，请检查仓库权限后重试。');

  let data: unknown;
  let status: 'success' | 'error' = 'success';
  let preview: string;

  try {
    switch (input.toolName) {
      case 'rag_search_code': {
        const query = String(input.args.query || '').trim() || 'API route security';
        const topK = Math.max(1, Math.min(10, Number(input.args.topK || 5)));
        const { chunks } = buildOrGetRagIndex({
          owner: input.owner,
          repoUrl,
          fullName,
          commitSha: resolved.commitSha,
          files: resolved.files,
        });
        const trace = searchChunksHybrid(chunks, query, topK);
        data = trace;
        preview = `命中 ${trace.hits.length}/${trace.totalChunks} 个代码切片 (${trace.elapsedMs}ms)`;
        break;
      }
      case 'extract_api_endpoints': {
        const filter = String(input.args.pathFilter || '').toLowerCase().trim();
        const endpoints = extractApiEndpoints(resolved.files).filter(
          (ep) => !filter || ep.path.toLowerCase().includes(filter) || ep.sourceFile.toLowerCase().includes(filter),
        );
        data = { repo: fullName, count: endpoints.length, endpoints };
        preview = `识别到 ${endpoints.length} 个 API 路由端点`;
        break;
      }
      case 'analyze_module_architecture': {
        const arch = analyzeModuleArchitecture(resolved.files, fullName);
        const mode = String(input.args.diagramType || 'both');
        data = {
          repo: fullName,
          nodeCount: arch.nodes.length,
          edgeCount: arch.edges.length,
          nodes: arch.nodes,
          edges: arch.edges,
          ...(mode === 'flowchart' ? { mermaidFlowchart: arch.mermaidFlowchart } : mode === 'sequence' ? { mermaidSequence: arch.mermaidSequence } : { mermaidFlowchart: arch.mermaidFlowchart, mermaidSequence: arch.mermaidSequence }),
        };
        preview = `${arch.nodes.length} 个模块节点 · ${arch.edges.length} 条内部依赖边`;
        break;
      }
      case 'security_guardrail_scan': {
        const customContent = typeof input.args.content === 'string' ? input.args.content : '';
        const targetPath = typeof input.args.filePath === 'string' ? input.args.filePath : '';
        let scanText = customContent;
        if (!scanText) {
          const targetFiles = targetPath
            ? resolved.files.filter((f) => f.path === targetPath)
            : resolved.files;
          scanText = targetFiles.map((f) => `// ${f.path}\n${f.content}`).join('\n\n');
        }
        const report = runSecurityGuard(scanText, resolved.files);
        data = report;
        preview = `安全评分 ${report.score}/100 · 告警 ${report.findings.length} 项`;
        break;
      }
      case 'generate_test_blueprint': {
        const targetPath = String(input.args.filePath || '');
        const file = resolved.files.find((f) => f.path === targetPath) || resolved.files.find((f) => f.language === 'typescript' || f.language === 'python') || resolved.files[0];
        if (!file) throw new Error('当前工程没有可用于提取测试骨架的代码文件。');
        const blueprint = generateTestBlueprint(file);
        data = { filePath: file.path, ...blueprint };
        preview = `${file.path} · 提取 ${blueprint.targets.length} 个可测函数/接口 (${blueprint.framework})`;
        break;
      }
      default:
        throw new Error(`未知内置 MCP 工具：${input.toolName}`);
    }
  } catch (error) {
    status = 'error';
    data = { error: error instanceof Error ? error.message : '工具执行异常' };
    preview = error instanceof Error ? error.message : '执行失败';
  }

  const record: McpInvocationRecord = {
    id: randomUUID().slice(0, 8),
    toolName: input.toolName,
    source: 'builtin-mcp',
    argsSummary: JSON.stringify(input.args).slice(0, 120),
    status,
    durationMs: Date.now() - started,
    resultPreview: preview,
    timestamp: new Date().toISOString(),
  };

  return { data, record };
}

/**
 * 处理标准 MCP JSON-RPC 2.0 协议请求（支持 initialize / tools/list / tools/call）。
 */
export async function handleMcpJsonRpc(
  owner: string,
  rpc: McpJsonRpcRequest,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  if (rpc.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: rpc.id,
      result: {
        protocolVersion: '2025-03-26',
        serverInfo: { name: 'RepoCare-CodeMCP', version: '1.0.0' },
        capabilities: { tools: { listChanged: false } },
      },
    };
  }

  const external = listExternalMcpServers(owner).filter(server => server.enabled && server.lastStatus === 'ok')
    .flatMap(server => server.discoveredTools.map(original => {
      const tool = server.toolDefinitions?.find(item => item.name === original);
      const prefix = createHash('sha256').update(server.id).digest('hex').slice(0, 16);
      return { server, original, definition: { name: 'ext_' + prefix + '__' + original, description: tool?.description ?? server.name,
        inputSchema: tool?.inputSchema ?? { type: 'object', properties: {} } } };
    }));
  if (rpc.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id: rpc.id,
      result: {
        tools: [...BUILTIN_MCP_TOOLS.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })), ...external.map(item => item.definition)],
      },
    };
  }

  if (rpc.method === 'tools/call') {
    const params = rpc.params || {};
    const name = String(params.name || '');
    const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
    if (params.arguments !== undefined && !object(params.arguments)) return { jsonrpc: '2.0', id: rpc.id, error: { code: -32602, message: '工具参数必须是对象。' } };
    const target = external.find(item => item.definition.name === name);
    if (target) {
      const start = performance.now();
      let result: Record<string, unknown>;
      try {
        result = await externalRpc(target.server, { jsonrpc: '2.0', id: rpc.id, method: 'tools/call', params: { name: target.original, arguments: args } }, signal);
        if (!Array.isArray(result.content)) throw new Error('外部工具结果缺少内容列表。');
      } catch (error) {
        result = { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : '外部工具调用失败。' }] };
      }
      const record: McpInvocationRecord = { id: randomUUID(), toolName: name, source: 'external-mcp',
        argsSummary: Object.keys(args).join('、').slice(0, 120), status: result.isError ? 'error' : 'success',
        durationMs: Math.round(performance.now() - start), timestamp: new Date().toISOString(),
        resultPreview: result.isError ? '外部调用失败' : '已收到外部工具结果' };
      ensureMcpTable().prepare('INSERT INTO mcp_external_calls (id, owner, state_json) VALUES (?, ?, ?)').run(record.id, owner, JSON.stringify(record));
      return { jsonrpc: '2.0', id: rpc.id, result: { ...result, _meta: { ...(object(result._meta) ? result._meta : {}), invocation: record } } };
    }
    if (!BUILTIN_MCP_TOOLS.some(tool => tool.name === name)) return { jsonrpc: '2.0', id: rpc.id, error: { code: -32602, message: '未注册或未启用的工具。' } };
    const { data, record } = await executeBuiltinMcpTool({ owner, toolName: name, args, signal });
    if (record.status === 'error') {
      return {
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          _meta: { invocation: record },
        },
      };
    }
    return {
      jsonrpc: '2.0',
      id: rpc.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        structuredContent: data,
        _meta: { invocation: record },
      },
    };
  }

  return {
    jsonrpc: '2.0',
    id: rpc.id,
    error: { code: -32601, message: `不支持的 MCP 方法：${rpc.method}` },
  };
}
