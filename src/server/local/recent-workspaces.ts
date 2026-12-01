import { lstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { RecentLocalWorkspaceEntry } from '../../contracts/local-dev';
import { isCliSnapshotWorkspace, type LocalWorkspaceState } from '../../contracts/zones';
import { cachedSchema } from '../audit/schema';
import { db } from '../audit/store';
import { workbenchTransaction } from '../workbench/store';

const historyLimit = 8;
const historyDb = cachedSchema(db, database => {
  database.exec(`
    CREATE TABLE IF NOT EXISTS local_workspace_history (
      owner TEXT NOT NULL,
      root_path TEXT NOT NULL,
      state TEXT NOT NULL,
      last_opened_at TEXT NOT NULL,
      PRIMARY KEY (owner, root_path)
    )
  `);
});

function existingDirectoryPath(rootPath: string): string | undefined {
  try {
    if (!lstatSync(rootPath, { throwIfNoEntry: false })?.isDirectory()) return undefined;
    const canonical = realpathSync.native(rootPath);
    const gitMarker = lstatSync(join(canonical, '.git'), { throwIfNoEntry: false });
    if (!gitMarker?.isDirectory() && !gitMarker?.isFile()) return undefined;
    return canonical;
  } catch {
    // 目录可能已卸载或当前用户已失去访问权限。
    return undefined;
  }
}

export function recordRecentLocalWorkspace(
  owner: string,
  workspace: LocalWorkspaceState,
): RecentLocalWorkspaceEntry[] {
  if (!workspace.rootPath || isCliSnapshotWorkspace(workspace)) return listRecentLocalWorkspaces(owner);

  const requestedPath = resolve(workspace.rootPath);
  const rootPath = existingDirectoryPath(requestedPath);
  if (!rootPath) return listRecentLocalWorkspaces(owner);
  const database = historyDb();
  workbenchTransaction(() => {
    const entry: RecentLocalWorkspaceEntry = {
      rootPath,
      fullName: workspace.fullName,
      repoName: workspace.repoName,
      branch: workspace.branch,
      headSha: workspace.headSha,
      detectedRemoteUrl: workspace.detectedRemoteUrl,
      detectedProvider: workspace.detectedProvider,
      lastOpenedAt: new Date().toISOString(),
    };
    if (requestedPath !== rootPath) {
      // 重开旧版按目录别名保存的条目时，改用真实路径去重。
      database.prepare('DELETE FROM local_workspace_history WHERE owner = ? AND root_path = ?')
        .run(owner, requestedPath);
    }
    // 替换时分配新的 rowid，保证同一毫秒内重开的仓库也能排在最前面。
    database.prepare(`
      INSERT OR REPLACE INTO local_workspace_history (owner, root_path, state, last_opened_at)
      VALUES (?, ?, ?, ?)
    `).run(owner, rootPath, JSON.stringify(entry), entry.lastOpenedAt);
    database.prepare(`
      DELETE FROM local_workspace_history WHERE rowid IN (
        SELECT rowid FROM local_workspace_history WHERE owner = ?
        ORDER BY last_opened_at DESC, rowid DESC LIMIT -1 OFFSET ?
      )
    `).run(owner, historyLimit);
  });
  return listRecentLocalWorkspaces(owner);
}

export function listRecentLocalWorkspaces(owner: string): RecentLocalWorkspaceEntry[] {
  const rows = historyDb().prepare(`
    SELECT state FROM local_workspace_history WHERE owner = ?
    ORDER BY last_opened_at DESC, rowid DESC LIMIT ?
  `).all(owner, historyLimit) as { state: string }[];
  return rows.map(row => {
    const entry: RecentLocalWorkspaceEntry = JSON.parse(row.state);
    return { ...entry, exists: existingDirectoryPath(entry.rootPath) !== undefined };
  });
}

export function removeRecentLocalWorkspace(
  owner: string,
  rootPath: string,
): RecentLocalWorkspaceEntry[] {
  if (!rootPath) return listRecentLocalWorkspaces(owner);
  const requestedPath = resolve(rootPath);
  const canonicalPath = existingDirectoryPath(requestedPath);
  // 保留原路径匹配，使旧版历史和已移走的目录也能删除。
  historyDb().prepare('DELETE FROM local_workspace_history WHERE owner = ? AND root_path IN (?, ?)')
    .run(owner, requestedPath, canonicalPath ?? requestedPath);
  return listRecentLocalWorkspaces(owner);
}
