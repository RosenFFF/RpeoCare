'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import {
  AlertCircle,
  ArrowRight,
  ChevronUp,
  FolderGit2,
  FolderOpen,
  LoaderCircle,
  RefreshCw,
} from 'lucide-react';
import type {} from '@/contracts/desktop';
import { changed } from './client';
import { RepositoryChooser } from './repository-chooser';
import './project-connection.css';

export function ProjectConnection({ id, hint }: { id?: string; hint?: string }) {
  const heading = useId();
  const region = useRef<HTMLElement>(null);

  useEffect(() => {
    if (id && window.location.hash === `#${id}`) {
      region.current?.querySelector<HTMLInputElement>('input[type="url"]')?.focus();
    }
  }, [id]);

  return (
    <section ref={region} id={id} className="project-connection pc-hero-card" aria-labelledby={heading}>
      <div className="project-connection-title">
        <span className="pc-emblem" aria-hidden="true">
          <FolderGit2 size={21} />
        </span>
        <div>
          <h2 id={heading}>尚未连接项目</h2>
          {hint && <p className="pc-inline-hint">{hint}</p>}
        </div>
      </div>
      <RepositoryChooser addressOnly />
    </section>
  );
}

export function ProjectConnectionPrompt({
  description,
  footer,
}: {
  description: string;
  footer?: ReactNode;
}) {
  const heading = useId();
  const formId = useId();
  const form = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [isDesktop, setIsDesktop] = useState(false);
  const [localBusy, setLocalBusy] = useState(false);
  const [localError, setLocalError] = useState('');

  useEffect(() => {
    if (typeof window !== 'undefined' && window.repocareDesktop?.isDesktop) {
      setIsDesktop(true);
    }
  }, []);

  useEffect(() => {
    if (expanded) {
      form.current?.querySelector<HTMLInputElement>('input[type="url"]')?.focus();
    }
  }, [expanded]);

  async function handlePickLocalFolder() {
    if (localBusy || !window.repocareDesktop) return;
    setLocalBusy(true);
    setLocalError('');
    try {
      const res = await window.repocareDesktop.pickAndImportLocalRepo();
      if (res.canceled) return;
      if (res.error) throw new Error(res.error);
      changed();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : '导入本地仓库失败，请重试。');
    } finally {
      setLocalBusy(false);
    }
  }

  return (
    <div className="pc-stage">
      <section className="project-connection pc-prompt" aria-labelledby={heading}>
        <div className="pc-card-body">
          <span className="pc-emblem" aria-hidden="true">
            <FolderGit2 size={22} />
          </span>

          <div className="pc-prompt-copy">
            <h2 id={heading}>尚未连接项目</h2>
            <p>{description}</p>
          </div>

          <div className="pc-prompt-actions">
            <button
              type="button"
              className={`button ${expanded ? 'button-secondary' : 'button-primary'} pc-prompt-toggle`}
              aria-expanded={expanded}
              aria-controls={formId}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? (
                <>
                  收起 <ChevronUp size={15} aria-hidden="true" />
                </>
              ) : (
                <>
                  快速连接 GitHub / Gitee <ArrowRight size={15} aria-hidden="true" />
                </>
              )}
            </button>

            {isDesktop && !expanded && (
              <button
                type="button"
                className="button button-secondary pc-local-btn"
                disabled={localBusy}
                onClick={() => void handlePickLocalFolder()}
              >
                <FolderOpen size={15} aria-hidden="true" />
                {localBusy ? '正在导入…' : '选择本地文件夹'}
              </button>
            )}
            {!isDesktop && !expanded && (
              <Link href="/local" className="button button-secondary pc-local-btn">
                <FolderOpen size={15} aria-hidden="true" />
                连接本地目录
              </Link>
            )}
          </div>

          {localError && (
            <p className="pc-local-error" role="alert">
              {localError}
            </p>
          )}

          <div ref={form} id={formId} className="pc-prompt-form" hidden={!expanded}>
            <RepositoryChooser addressOnly />
          </div>
        </div>

        {footer && <div className="pc-card-footer">{footer}</div>}
      </section>
    </div>
  );
}

export function ProjectConnectionState({
  loaded,
  error,
  retry,
  description,
  footer,
}: {
  loaded: boolean;
  error: string;
  retry: () => void;
  description: string;
  footer?: ReactNode;
}) {
  if (error) {
    return (
      <div className="pc-stage">
        <div className="pc-state-card is-error" role="alert">
          <span className="pc-state-icon" aria-hidden="true">
            <AlertCircle size={20} />
          </span>
          <p>{error}</p>
          <button type="button" className="button button-secondary" onClick={retry}>
            <RefreshCw size={14} aria-hidden="true" />
            重新读取
          </button>
        </div>
      </div>
    );
  }

  if (!loaded) {
    return (
      <div className="pc-stage">
        <p className="pc-loading-pill" role="status">
          <LoaderCircle size={16} className="aw-spin" aria-hidden="true" />
          正在读取项目…
        </p>
      </div>
    );
  }

  return <ProjectConnectionPrompt description={description} footer={footer} />;
}
