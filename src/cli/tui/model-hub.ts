import { createDecipheriv, randomUUID } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseEnv } from 'node:util';
import { z } from 'zod';
import { protocols, type ModelProtocol, type RuntimeConnection } from '../../contracts/models';
import { testConnection, validateModelEndpoint } from '../../server/models/adapter';
import { readActiveDesktopBridge } from '../context';

export interface StoredCliModelConfig {
  schemaVersion: 1;
  provider: string;
  protocol: ModelProtocol;
  modelId: string;
  baseUrl: string;
  apiKey: string;
  updatedAt: string;
}

type ModelInput = {
  provider: string; modelId: string; apiKey: string; baseUrl?: string; protocol?: ModelProtocol;
};
type EffectiveConnection = {
  connection: RuntimeConnection | null;
  source: 'cli-config' | 'env' | 'dotenv' | 'workbench-db' | 'none';
  maskedKey?: string;
};

const installationRoot = resolve(__dirname, '../../..');
const defaultUrls = new Map([
  ['anthropic', 'https://api.anthropic.com'],
  ['deepseek', 'https://api.deepseek.com'],
  ['openrouter', 'https://openrouter.ai/api/v1'],
  ['openai', 'https://api.openai.com/v1'],
]);
const requiredText = z.string().trim().min(1);
const protocolSchema = z.enum(protocols);
const modelFields = z.object({
  provider: requiredText, modelId: requiredText, apiKey: requiredText,
  protocol: protocolSchema.optional(), baseUrl: z.string().trim().optional(),
});
const storedSchema = modelFields.extend({
  schemaVersion: z.literal(1), protocol: protocolSchema, baseUrl: z.string(),
  updatedAt: z.string().refine(value => Number.isFinite(Date.parse(value))),
});

function maskedKey(key: string): string {
  return key.length < 8 ? '***' : key.slice(0, 3) + '...' + key.slice(-4);
}

function modelConnection(input: unknown, source: 'cli-config' | 'env' | 'dotenv'): RuntimeConnection {
  const parsed = modelFields.safeParse(input);
  if (!parsed.success) throw new Error('请填写服务商、模型 ID 和 API 密钥，并选择受支持的协议。');
  const { provider, modelId, apiKey } = parsed.data;
  const url = parsed.data.baseUrl || defaultUrls.get(provider);
  return {
    id: source === 'env' ? 'environment' : source, revision: 1,
    name: source === 'cli-config' ? 'CLI 模型连接' : '环境变量连接',
    provider, modelId, apiKey,
    protocol: parsed.data.protocol ?? (provider === 'anthropic' ? 'anthropic-messages' : 'openai-completions'),
    baseUrl: url ? validateModelEndpoint(url) : '', contextWindow: null, maxTokens: null,
  };
}

export function resolveCliModelConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.REPOCARE_CLI_MODEL_PATH?.trim() || join(homedir(), '.repocare', 'cli-model.json');
}

export function saveCliModelConfig(input: ModelInput, env: NodeJS.ProcessEnv = process.env): {
  path: string; maskedKey: string; connection: RuntimeConnection;
} {
  const connection = modelConnection(input, 'cli-config');
  const { provider, protocol, modelId, baseUrl, apiKey } = connection;
  const config: StoredCliModelConfig = {
    schemaVersion: 1, provider, protocol, modelId, baseUrl, apiKey, updatedAt: new Date().toISOString(),
  };
  const path = resolveCliModelConfigPath(env);
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.cli-model-${randomUUID()}.tmp`);
  const descriptor = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(descriptor, JSON.stringify(config, null, 2) + '\n', 'utf8');
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporary, path);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
  return { path, maskedKey: maskedKey(apiKey), connection };
}

export function clearCliModelConfig(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    unlinkSync(resolveCliModelConfigPath(env));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function readConfigText(path: string): string {
  if (!lstatSync(path).isFile()) throw new Error('配置路径必须指向普通文件。');
  return readFileSync(path, 'utf8');
}

function fromEnvironment(env: Record<string, string | undefined>, source: 'env' | 'dotenv'): RuntimeConnection | null {
  try {
    return modelConnection({
      provider: env.REPOCARE_AI_PROVIDER, modelId: env.REPOCARE_AI_MODEL, apiKey: env.REPOCARE_AI_API_KEY,
      baseUrl: env.REPOCARE_AI_BASE_URL, protocol: env.REPOCARE_AI_PROTOCOL?.trim() || undefined,
    }, source);
  } catch {
    return null;
  }
}

const workbenchMetadata = z.object({
  revision: z.number().int().positive(), name: requiredText, provider: requiredText,
  modelId: requiredText, baseUrl: z.string(), protocol: protocolSchema,
  contextWindow: z.number().int().positive().nullish(), maxTokens: z.number().int().positive().nullish(),
});

// 与工作台 v1 密文格式保持一致；只读解析环境变量主密钥或数据库同目录的 32 字节 .model-key，绝不自动创建密钥文件。
function resolveReadOnlyMasterKey(dbPath: string, env: NodeJS.ProcessEnv): Buffer | null {
  const configured = env.REPOCARE_MASTER_KEY?.trim();
  if (configured) {
    return /^[a-f0-9]{64}$/i.test(configured) ? Buffer.from(configured, 'hex') : null;
  }
  try {
    const keyPath = join(dirname(dbPath), '.model-key');
    if (!lstatSync(keyPath, { throwIfNoEntry: false })?.isFile()) return null;
    const rawKey = readFileSync(keyPath);
    return rawKey.length === 32 ? rawKey : null;
  } catch {
    return null;
  }
}

function decryptWorkbenchKey(secret: string, masterKey: Buffer, owner: string, id: string): string {
  const [version, iv, tag, ciphertext, extra] = secret.split('.');
  if (version !== 'v1' || !iv || !tag || !ciphertext || extra !== undefined) throw new Error('模型密文无效。');
  const decipher = createDecipheriv('aes-256-gcm', masterKey, Buffer.from(iv, 'base64'), {
    authTagLength: 16,
  });
  decipher.setAAD(Buffer.from(`model:${owner}:${id}`));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64')), decipher.final()]).toString('utf8');
}

// 服务端 getDefaultRuntime 会初始化表并缓存可写连接。CLI 用一次只读查询取得同一所有者的默认记录。
function readWorkbenchDefault(path: string, owner: string, masterKey: Buffer | null): RuntimeConnection | null {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return null;
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const row = database.prepare(`
      SELECT c.id, c.state, c.secret FROM model_defaults d
      JOIN model_connections c ON c.owner = d.owner AND c.id = d.connection_id
      WHERE d.owner = ?
    `).get(owner);
    if (!row || typeof row.id !== 'string' || typeof row.state !== 'string' || typeof row.secret !== 'string') return null;
    const item = workbenchMetadata.parse(JSON.parse(row.state));
    const baseUrl = item.baseUrl && validateModelEndpoint(item.baseUrl);
    if (row.secret && !masterKey) return null;
    const apiKey = row.secret && masterKey ? decryptWorkbenchKey(row.secret, masterKey, owner, row.id) : '';
    if (!apiKey && !(baseUrl && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseUrl).hostname))) return null;
    return { ...item, id: row.id, baseUrl, apiKey, contextWindow: item.contextWindow ?? null, maxTokens: item.maxTokens ?? null };
  } finally {
    database.close();
  }
}

function trustedDotenvDirectories(env: NodeJS.ProcessEnv): string[] {
  // [H-01] 安全护栏：严禁从被检查的外部目标仓库 params.cwd 读取 .env / .env.local，防止恶意仓库重定向模型接口窃取源码。
  const explicitModelPath = env.REPOCARE_CLI_MODEL_PATH?.trim();
  if (explicitModelPath) {
    return [dirname(resolve(explicitModelPath))];
  }
  const userHome = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return [...new Set([join(userHome, '.repocare'), installationRoot])];
}

export function resolveEffectiveCliConnection(params: {
  cwd?: string; env?: NodeJS.ProcessEnv; desktopOwner?: string;
} = {}): EffectiveConnection {
  const env = params.env ?? process.env;
  try {
    const config = storedSchema.parse(JSON.parse(readConfigText(resolveCliModelConfigPath(env))));
    const connection = modelConnection(config, 'cli-config');
    return { connection, source: 'cli-config', maskedKey: maskedKey(connection.apiKey) };
  } catch { /* 缺失、损坏或版本不兼容时继续探测，不回显文件内容。 */ }

  const environment = fromEnvironment(env, 'env');
  if (environment) return { connection: environment, source: 'env', maskedKey: maskedKey(environment.apiKey) };

  for (const directory of trustedDotenvDirectories(env)) {
    for (const file of ['.env.local', '.env']) {
      try {
        // 每份受信任配置独立解析，绝不读取外部不可信仓库目录。
        const connection = fromEnvironment(parseEnv(readConfigText(join(directory, file))), 'dotenv');
        if (connection) return { connection, source: 'dotenv', maskedKey: maskedKey(connection.apiKey) };
      } catch { /* 当前文件不可读时继续检查下一来源。 */ }
    }
  }

  const owner = params.desktopOwner?.trim() || readActiveDesktopBridge(env)?.owner;
  if (owner) {
    try {
      const explicitPath = env.REPOCARE_DB_PATH?.trim();
      const dbPath = explicitPath ? resolve(installationRoot, explicitPath) : join(installationRoot, 'data', 'repocare.sqlite');
      const masterKey = resolveReadOnlyMasterKey(dbPath, env);
      const connection = readWorkbenchDefault(dbPath, owner, masterKey);
      if (connection) return { connection, source: 'workbench-db', maskedKey: connection.apiKey ? maskedKey(connection.apiKey) : undefined };
    } catch { /* 工作台可能尚未建表、正在占用数据库或已更换主密钥。 */ }
  }
  return { connection: null, source: 'none' };
}

export async function probeCliModelConnection(connection: RuntimeConnection, signal?: AbortSignal): Promise<{
  ok: boolean; message: string; latencyMs: number;
}> {
  return testConnection(connection, signal);
}
