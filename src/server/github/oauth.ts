import type { NextRequest } from 'next/server';
import * as oauth from 'oauth4webapi';
import { isLocalLoopbackHeaders, isLoopbackHost } from '../local/access-guard';

export const githubServer: oauth.AuthorizationServer = {
  issuer: 'https://github.com/login/oauth',
  authorization_endpoint: 'https://github.com/login/oauth/authorize',
  token_endpoint: 'https://github.com/login/oauth/access_token',
};

const defaultLoopbackOrigin = 'http://127.0.0.1:3000';

/**
 * 在未显式配置 REPOCARE_APP_URL 时，安全推导当前本机回环请求的动态源（如 Desktop :3210 端口）；
 * 若请求非回环或携带非回环转发头，一律回退至 http://127.0.0.1:3000 防止 Host 头毒化攻击。
 */
function resolveSafeOauthOrigin(request?: NextRequest): string {
  const configured = process.env.REPOCARE_APP_URL?.trim();
  if (configured) return configured;
  if (!request) return defaultLoopbackOrigin;

  if (!isLocalLoopbackHeaders(request.headers, request.nextUrl.host)) {
    return defaultLoopbackOrigin;
  }

  const protocol = request.nextUrl.protocol === 'https:' ? 'https:' : 'http:';
  const rawHost = request.headers.get('host');
  if (rawHost !== null) {
    if (!isLoopbackHost(rawHost)) return defaultLoopbackOrigin;
    try {
      return new URL(`${protocol}//${rawHost.trim()}`).origin;
    } catch {
      return defaultLoopbackOrigin;
    }
  }

  if (isLoopbackHost(request.nextUrl.host) && ['http:', 'https:'].includes(request.nextUrl.protocol)) {
    return request.nextUrl.origin;
  }

  return defaultLoopbackOrigin;
}

export function oauthConfig(request?: NextRequest) {
  const id = process.env.GITHUB_CLIENT_ID;
  const secret = process.env.GITHUB_CLIENT_SECRET;
  const origin = resolveSafeOauthOrigin(request);
  if (!id || !secret) {
    throw new Error('GitHub 登录未配置，请设置 GITHUB_CLIENT_ID、GITHUB_CLIENT_SECRET 和 REPOCARE_APP_URL。');
  }
  const url = new URL(origin);
  if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('公网登录必须使用 HTTPS。');
  }
  return {
    client: { client_id: id } satisfies oauth.Client,
    secret,
    origin: url.origin,
    callback: `${url.origin}/api/auth/github/callback`,
  };
}
