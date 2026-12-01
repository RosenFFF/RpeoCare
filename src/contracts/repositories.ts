import type { RemoteProvider } from './zones';

export interface GithubRepositoryChoice {
  id: number;
  provider?: RemoteProvider;
  fullName: string;
  url: string;
  description: string;
  private: boolean;
  fork: boolean;
  archived: boolean;
  owned: boolean;
  permission: 'admin' | 'maintain' | 'write' | 'read' | 'unknown';
}
export interface GithubRepositoryPage {
  provider?: RemoteProvider;
  repositories: GithubRepositoryChoice[];
  page: number;
  hasMore: boolean;
  login: string;
  privateAccessAuthorized: boolean;
}
