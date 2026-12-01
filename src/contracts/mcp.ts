/**
 * 标准 MCP (Model Context Protocol) 协议接入与工具调用监控契约定义。
 */

/** 标准 MCP 工具 JSON Schema 描述 */
export interface McpToolDefinition {
  name: string;
  description: string;
  category: 'rag' | 'architecture' | 'api-docs' | 'security' | 'testing';
  source: 'builtin' | 'external';
  serverName?: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, { type: string; description: string; enum?: string[] }>;
    required?: string[];
  };
}

/** 外部 MCP Server 连接配置 */
export interface McpServerConfig {
  id: string;
  name: string;
  endpointUrl: string;
  transport: 'streamable-http';
  enabled: boolean;
  lastCheckedAt?: string;
  lastStatus?: 'ok' | 'error';
  lastMessage?: string;
  discoveredTools: string[];
  toolDefinitions?: { name: string; description?: string; inputSchema: Record<string, unknown> }[];
}

/** Agent 或工具面板执行一次 MCP / Function Calling 的结构化记录 */
export interface McpInvocationRecord {
  id: string;
  toolName: string;
  source: 'builtin-mcp' | 'external-mcp' | 'pi-tool';
  argsSummary: string;
  status: 'running' | 'success' | 'error';
  durationMs: number;
  resultPreview: string;
  timestamp: string;
}

/** MCP JSON-RPC 2.0 请求结构 */
export interface McpJsonRpcRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}
