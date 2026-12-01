import { NextRequest } from 'next/server';
import { accountSession, authDb, githubAccount, hash } from '@/server/github/connection';
import { ensureSameOrigin, errorResponse, jsonResponse, session } from '@/server/audit/http';
import { getProject } from '@/server/workbench/store';

function emailAccountSummary(owner: string): { login: string; canWrite: false } | null {
  const database = authDb();
  const tableExists = database
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='email_accounts'")
    .get();
  if (!tableExists) return null;
  const row = database
    .prepare('SELECT email, name FROM email_accounts WHERE owner=?')
    .get(owner) as { email: string; name: string } | undefined;
  if (!row) return null;
  return { login: row.name || row.email, canWrite: false };
}

export async function GET(request: NextRequest) {
  const owner = accountSession(request.cookies.get('repocare_login')?.value);
  if (request.nextUrl.searchParams.get('view') === 'welcome') {
    if (owner) return jsonResponse({ projectAction: null });
    if (process.env.REPOCARE_REQUIRE_LOGIN === 'true') return jsonResponse({ projectAction: 'login' });
    const guest = session(request);
    const project = guest ? getProject(guest) : null;
    const connected = project && project.sourceKind !== 'sample' && (project.sourceKind !== 'local' || project.connectedRepoUrl);
    return jsonResponse({ projectAction: connected ? null : 'connect' });
  }
  const ghAccount = owner ? githubAccount(owner) : null;
  const fallbackEmail = owner && !ghAccount ? emailAccountSummary(owner) : null;
  return jsonResponse({
    configured: !!(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET),
    signedIn: !!owner,
    account: ghAccount ? { login: ghAccount.login, canWrite: ghAccount.canWrite } : fallbackEmail,
  });
}

export async function DELETE(request: NextRequest) {
  try {
    ensureSameOrigin(request);
    const token = request.cookies.get('repocare_login')?.value;
    if (token) authDb().prepare('DELETE FROM login_sessions WHERE hash=?').run(hash(token));
    const response = jsonResponse({ ok: true });
    response.cookies.delete('repocare_login');
    response.cookies.delete('repocare_audit_session');
    return response;
  } catch {
    return errorResponse('无法退出登录。');
  }
}
