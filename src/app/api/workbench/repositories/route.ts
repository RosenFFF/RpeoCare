import type { NextRequest } from 'next/server';
import { errorResponse, jsonResponse, session } from '@/server/audit/http';
import { giteeAccountSummary } from '@/server/gitee/connection';
import { accountSession, githubAccount } from '@/server/github/connection';
import { repositoryQuery } from '@/server/github/repositories';
import { listRemoteRepositories } from '@/server/remote/gateway';

export async function GET(request: NextRequest) {
  const { provider = 'github', ...query } = Object.fromEntries(request.nextUrl.searchParams);
  if (provider !== 'github' && provider !== 'gitee') return errorResponse('仓库平台仅支持 GitHub 或 Gitee。');
  try {
    const loginCookie = request.cookies.get('repocare_login')?.value;
    let owner: string | undefined;
    if (provider === 'gitee') {
      owner = session(request) || accountSession(loginCookie);
      if (!owner || !giteeAccountSummary(owner)) return errorResponse('请先绑定 Gitee 私人令牌，再选择账户仓库。', 401);
    } else {
      owner = accountSession(loginCookie);
      if (!owner || !githubAccount(owner)) return errorResponse('请先使用 GitHub 登录，再选择账户仓库。', 401);
    }
    const parsed = repositoryQuery.safeParse(query);
    if (!parsed.success) return errorResponse('仓库分页或分类参数无效。');
    return jsonResponse(await listRemoteRepositories(owner, provider, parsed.data, request.signal));
  } catch {
    const platform = provider === 'gitee' ? 'Gitee' : 'GitHub';
    return errorResponse(`无法读取 ${platform} 仓库列表，请重试；也可以手动输入仓库地址。请检查账户授权、组织访问限制和 API 额度。`, 502);
  }
}
