import { BlockList, isIP } from 'node:net';
import type { NextRequest, NextResponse } from 'next/server';
import { errorResponse, requestOrigin } from '../audit/http';
import { authenticateCliBearer } from '../cli/store';

/**
 * 严格本机回环访问守卫：
 * 仅认可 127.0.0.0/8、::1 与 localhost，彻底拒绝 RFC1918 私网、链路本地与伪造转发头，
 * 并对非 GET/HEAD 的状态变更/执行请求强制要求同源浏览器凭据或合法 CLI Bearer 令牌。
 */
const loopbackAddresses = new BlockList();
loopbackAddresses.addSubnet('127.0.0.0', 8, 'ipv4');
loopbackAddresses.addAddress('::1', 'ipv6');

const hostWithPortPattern = /^([a-z0-9.-]+|\[[a-f0-9:.]+\])(?::(\d{1,5}))?$/i;

/** 判断纯 IP 或主机名是否为严格本机回环（不含端口） */
export function isLoopbackAddress(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.toLowerCase() === 'localhost') return true;
  const unwrapped = trimmed.startsWith('[') && trimmed.endsWith(']')
    ? trimmed.slice(1, -1)
    : trimmed;
  const mappedIpv4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(unwrapped)?.[1];
  if (mappedIpv4) {
    return isIP(mappedIpv4) === 4 && loopbackAddresses.check(mappedIpv4, 'ipv4');
  }
  const family = isIP(unwrapped);
  if (family === 4) return loopbackAddresses.check(unwrapped, 'ipv4');
  if (family === 6) return loopbackAddresses.check(unwrapped, 'ipv6');
  return false;
}

/** 判断 Host 或带可选端口的回环端点（localhost / 127.x.x.x / [::1]，端口 <= 65535） */
export function isLoopbackHost(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const match = hostWithPortPattern.exec(trimmed);
  if (!match) return false;
  const [, hostPart, portPart] = match;
  if (portPart !== undefined && Number(portPart) > 65535) return false;
  if (hostPart.startsWith('[')) {
    return isLoopbackAddress(hostPart);
  }
  if (hostPart.toLowerCase() === 'localhost') return true;
  return isIP(hostPart) === 4 && loopbackAddresses.check(hostPart, 'ipv4');
}

/** 判断代理链中的单跳地址（支持纯 IPv6 ::1，或带端口的 IPv4/[::1]/localhost） */
function isLoopbackForwardedHop(raw: string): boolean {
  const trimmed = raw.trim().replace(/^"|"$/g, '');
  if (!trimmed) return false;
  if (isLoopbackAddress(trimmed)) return true;
  return isLoopbackHost(trimmed);
}

/** 解析并逐项核验 RFC 7239 Forwarded 头，任何非回环 for/by/host 立即拒绝 */
function isLoopbackRfc7239Forwarded(rawHeader: string): boolean {
  const trimmed = rawHeader.trim();
  if (!trimmed) return false;
  const elements = trimmed.split(',');
  for (const element of elements) {
    const part = element.trim();
    if (!part) return false;
    let checkedAddressOrHost = false;
    for (const directive of part.split(';')) {
      const token = directive.trim();
      if (!token) return false;
      const eqIndex = token.indexOf('=');
      if (eqIndex <= 0) return false;
      const key = token.slice(0, eqIndex).trim().toLowerCase();
      const rawVal = token.slice(eqIndex + 1).trim();
      const unquoted = rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2
        ? rawVal.slice(1, -1)
        : rawVal;
      if (!unquoted) return false;
      if (key === 'for' || key === 'by') {
        if (!isLoopbackForwardedHop(unquoted)) return false;
        checkedAddressOrHost = true;
      } else if (key === 'host') {
        if (!isLoopbackHost(unquoted)) return false;
        checkedAddressOrHost = true;
      } else if (key === 'proto') {
        if (!/^(?:http|https)$/i.test(unquoted)) return false;
      }
    }
    if (!checkedAddressOrHost) return false;
  }
  return true;
}

/**
 * 校验请求头中的 Host 与全部代理转发头（x-forwarded-for / x-real-ip / x-forwarded-host / forwarded）是否严格为本机回环。
 */
export function isLocalLoopbackHeaders(headers: Headers, fallbackHost?: string): boolean {
  if (process.env.REPOCARE_ALLOW_LOCAL_WORKSPACE === 'true') return true;

  const hostHeader = headers.get('host');
  const effectiveHost = hostHeader ?? fallbackHost ?? '';
  if (!isLoopbackHost(effectiveHost)) return false;

  const xff = headers.get('x-forwarded-for');
  if (xff !== null) {
    const hops = xff.split(',');
    if (!hops.length || !hops.every(isLoopbackForwardedHop)) return false;
  }

  const realIp = headers.get('x-real-ip');
  if (realIp !== null) {
    const ips = realIp.split(',');
    if (!ips.length || !ips.every(isLoopbackForwardedHop)) return false;
  }

  const forwardedHost = headers.get('x-forwarded-host');
  if (forwardedHost !== null) {
    const hosts = forwardedHost.split(',');
    if (!hosts.length || !hosts.every(item => isLoopbackHost(item))) return false;
  }

  const forwarded = headers.get('forwarded');
  if (forwarded !== null && !isLoopbackRfc7239Forwarded(forwarded)) {
    return false;
  }

  return true;
}

/**
 * 判断请求是否来自严格本机回环（供同机 CLI / OAuth 动态回环源检测复用）。
 * 当 Request 构造时未显式携带 Host 头，仅在其 URL 本身为严格回环且无非回环转发头时认作回环。
 */
export function isLoopbackRequest(request: NextRequest): boolean {
  if (process.env.REPOCARE_ALLOW_LOCAL_WORKSPACE === 'true') return true;
  if (!isLoopbackHost(request.nextUrl.host)) {
    const explicitHost = request.headers.get('host');
    if (!explicitHost || !isLoopbackHost(explicitHost)) return false;
  }
  return isLocalLoopbackHeaders(request.headers, request.nextUrl.host);
}

/**
 * 校验本机工作区读写与执行权限：
 * 1. REPOCARE_ALLOW_LOCAL_WORKSPACE === 'true' 时放行；
 * 2. Host 头（缺省时取请求网址的主机）及代理转发链中的地址均须为合法回环；
 * 3. 非 GET/HEAD 请求须携带有效的 CLI Bearer 令牌，或通过同源浏览器请求校验。
 */
export function allowsLocalWorkspaceRequest(request: NextRequest): boolean {
  if (process.env.REPOCARE_ALLOW_LOCAL_WORKSPACE === 'true') return true;
  const rawHost = request.headers.get('host');
  if (rawHost !== null) {
    if (!isLoopbackHost(rawHost)) return false;
  } else if (!isLoopbackHost(request.nextUrl.host)) {
    return false;
  }
  if (!isLocalLoopbackHeaders(request.headers, request.nextUrl.host)) return false;

  const method = (request.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') return true;

  const authHeader = request.headers.get('authorization');
  if (authHeader && authenticateCliBearer(authHeader)) {
    return true;
  }

  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite === 'cross-site') return false;

  const origin = request.headers.get('origin');
  if (origin !== null) {
    try {
      const parsedOrigin = new URL(origin);
      if (!isLoopbackHost(parsedOrigin.host)) return false;
    } catch {
      return false;
    }
    return origin === requestOrigin(request);
  }

  return secFetchSite === 'same-origin';
}

/**
 * Next.js 路由统一守卫包装：校验不通过时返回 403 JSON 错误响应，通过时返回 undefined。
 */
export function assertLocalWorkspaceAccess(
  request: NextRequest,
  deniedMessage = '出于安全边界保护，仅本机回环环境或 RepoCare Desktop 允许访问宿主机本地目录。',
): NextResponse | undefined {
  if (allowsLocalWorkspaceRequest(request)) return undefined;
  return errorResponse(deniedMessage, 403);
}
