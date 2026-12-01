'use client';
import Link from 'next/link';
import { BrandMark } from '@/shared/components/brand-mark';
import { DesktopNavigationButtons } from '@/shared/components/desktop-chrome-bridge';
import { useWorkbench } from './client';
import { RepositoryChooser } from './repository-chooser';

export function ProjectsPage() {
  const { data, error, refresh } = useWorkbench();
  const accounts = [
    data?.github && `GitHub · ${data.github.login}`,
    data?.gitee && `Gitee · ${data.gitee.login}`,
  ].filter(Boolean).join(' / ');
  const remoteProject = data?.remoteProject === undefined && data?.project?.sourceKind !== 'local'
    ? data?.project
    : data?.remoteProject;
  const hasRemoteProject = remoteProject && remoteProject.sourceKind !== 'sample';

  return <main className="projects-page" id="main-content">
    <header className="projects-header">
      <div className="projects-header-left">
        <DesktopNavigationButtons showLabel fallbackHref="/chat" />
        <Link href="/" className="brand" aria-label="返回 RepoCare 首页">
          <BrandMark /><span>RepoCare<span className="brand-dot">.</span></span>
        </Link>
      </div>
      <span className="projects-account">{accounts || '项目连接'}</span>
    </header>
    <section className="projects-intro"><h1>连接项目</h1></section>
    {error ? <div className="repo-state" role="alert">
      <p>{error}</p>
      <button className="button button-primary" type="button" onClick={() => void refresh()}>重新读取工作区</button>
    </div> : !data ? <p role="status">正在读取账户信息…</p> : <RepositoryChooser
      github={data.github}
      gitee={data.gitee}
      currentProject={(data.remoteProject ?? data.project)?.fullName}
      currentLocalPath={data.localProject?.rootPath}
      onConnected={() => window.location.assign('/workspace')}
    />}
    {(data?.localProject || hasRemoteProject) && <nav className="repo-tools" aria-label="返回工作空间">
      {data?.localProject && <Link className="repo-login" href="/local">返回本地开发空间</Link>}
      {hasRemoteProject && <Link className="repo-login" href="/overview">返回远端协同空间</Link>}
    </nav>}
  </main>;
}
