import { NextRequest, NextResponse } from 'next/server';
import { accountSession } from '@/server/github/connection';

const cliBearerPrefixPattern = /^Bearer\s+rc_cli_/i;

export function proxy(request: NextRequest) {
  if (process.env.REPOCARE_REQUIRE_LOGIN !== 'true') return NextResponse.next();
  if (accountSession(request.cookies.get('repocare_login')?.value)) return NextResponse.next();

  const pathname = request.nextUrl.pathname;
  if (
    (pathname === '/api/cli' || pathname.startsWith('/api/cli/') || pathname === '/api/mcp' || pathname.startsWith('/api/mcp/')) &&
    cliBearerPrefixPattern.test(request.headers.get('authorization') ?? '')
  ) {
    return NextResponse.next();
  }

  if (pathname.startsWith('/api/')) return NextResponse.json({ error: '请先登录账户。' }, { status: 401 });
  return NextResponse.redirect(new URL('/?auth=login', request.url));
}

export const config = {
  matcher: [
    '/workspace',
    '/projects',
    '/overview',
    '/studio',
    '/chat',
    '/local',
    '/audit',
    '/issues',
    '/pull-requests',
    '/improvements',
    '/settings',
    '/api/audit/:path*',
    '/api/cli',
    '/api/mcp',
    '/api/models/:path*',
    '/api/workbench/:path*',
  ],
};
