import { randomUUID } from 'node:crypto';
import { findSampleProjectById, saveLocalWorkspaceFiles } from '../../src/server/studio/sample-projects';
import { saveProject } from '../../src/server/workbench/store';

export const fixtureRepo = 'https://github.com/repocare-qa/maintenance-tests';

export function seedStudioSnapshot(owner: string = randomUUID(), fixture = 'nextjs-taskhub') {
  const files = findSampleProjectById(fixture)!.files;
  const sha = 'a'.repeat(40);
  const project = saveProject(owner, { repoUrl: fixtureRepo, fullName: 'repocare-qa/maintenance-tests', branch: 'trunk', sourceKind: 'github', sourceSha: sha });
  saveLocalWorkspaceFiles(owner, fixtureRepo, sha, files);
  return { project, cookie: `repocare_audit_session=${owner}` };
}
