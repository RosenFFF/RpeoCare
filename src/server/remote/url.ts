import type { ParsedRemoteRepository, RemoteProvider } from '../../contracts/zones';

const invalidRepositoryMessage =
  '请输入公开 GitHub 或 Gitee 仓库地址，例如 https://github.com/owner/repo 或 https://gitee.com/owner/repo，不含分支、查询参数或登录信息。';

// 直接匹配原始地址，避免网址解析器在校验前折叠点路径、反斜杠或默认端口。
const publicUrl = /^https:\/\/(github\.com|gitee\.com)\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})\/([A-Za-z0-9._-]{1,104})\/?$/i;
// 凭据仅可位于主机前，允许百分号编码的分隔符。
const httpsCredentials = /^https:\/\/(?:[A-Za-z0-9._~!$&'()*+,;=:-]|%[0-9a-f]{2})*@/i;
const scpRemote = /^git@([A-Za-z0-9.-]+):([^/]+\/[^/]+)$/;
const sshRemote = /^ssh:\/\/git@([A-Za-z0-9.-]+)\/([^/]+\/[^/]+)$/;

/**
 * 解析公开仓库的 HTTPS 地址，并移除末尾的斜杠和一个 `.git` 后缀。
 * @param input 仅含托管平台、所有者和仓库名的地址。
 * @returns 规范化的仓库信息，保留所有者与仓库名的原始大小写。
 * @throws 当地址格式、托管平台或仓库标识无效时抛出中文错误。
 */
export function parseRemoteRepositoryUrl(input: string): ParsedRemoteRepository {
  const match = typeof input === 'string' && publicUrl.exec(input);
  if (!match) throw new Error(invalidRepositoryMessage);

  const [, host, owner, rawName] = match;
  const name = rawName.endsWith('.git') ? rawName.slice(0, -4) : rawName;
  if (!name || name === '.' || name === '..' || name.length > 100) {
    throw new Error(invalidRepositoryMessage);
  }

  const provider = host.toLowerCase() === 'github.com' ? 'github' : 'gitee';
  const fullName = `${owner}/${name}`;
  return { provider, owner, name, fullName, url: `${remoteWebOrigin(provider)}/${fullName}` };
}

/**
 * 从本地 Git 远端配置中提取仓库信息，支持 HTTPS、SCP 风格和标准 SSH 地址。
 * @param rawRemote 配置中的原始地址，其中可能含有 HTTPS 登录凭据。
 * @returns 仅含公开地址的仓库信息，格式无效或平台不受支持时返回空值。
 */
export function tryParseGitRemoteUrl(rawRemote: string): ParsedRemoteRepository | null {
  if (typeof rawRemote !== 'string') return null;
  try {
    if (/^https:\/\//i.test(rawRemote)) {
      return parseRemoteRepositoryUrl(rawRemote.replace(httpsCredentials, 'https://'));
    }

    const match = scpRemote.exec(rawRemote) ?? sshRemote.exec(rawRemote);
    if (!match) return null;
    const [, host, path] = match;
    return parseRemoteRepositoryUrl(`https://${host}/${path}`);
  } catch {
    return null;
  }
}

/**
 * 根据公开仓库的 HTTPS 地址识别托管平台。
 * @param url 需要识别的公开仓库地址。
 * @returns 仓库所属的托管平台。
 * @throws 当地址不符合公开仓库地址格式时抛出中文错误。
 */
export function detectRemoteProvider(url: string): RemoteProvider {
  return parseRemoteRepositoryUrl(url).provider;
}

/**
 * 获取托管平台的 HTTPS 站点根地址。
 * @param provider 共享契约定义的托管平台。
 * @returns 不含末尾斜杠的站点根地址。
 */
export function remoteWebOrigin(provider: RemoteProvider): string {
  return provider === 'github' ? 'https://github.com' : 'https://gitee.com';
}
