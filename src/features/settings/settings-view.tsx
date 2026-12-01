'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { safeSettingsReturn } from '@/shared/lib/settings-navigation';
import '@/features/workbench/project-activity.css';
import { Check, Cpu, GitFork, Globe2, Info, PlugZap, RotateCcw, Save, Settings2, ShieldCheck, Terminal } from 'lucide-react';
import './settings-view.css';
import { GithubConnection } from '@/features/workbench/project-overview';
import { CliSettings } from './cli-settings';
import { GiteeSettings } from './gitee-settings';
import { McpSettings } from './mcp-settings';
import { ModelSettings } from './model-settings';
import { ProjectPolicySettings } from './project-policy';

import {
  DEFAULT_WORKSPACE_PREFERENCES,
  LEGACY_WORKSPACE_SETTINGS_STORAGE_KEY,
  parseWorkspacePreferences,
  WORKSPACE_SETTINGS_STORAGE_KEY,
  type WorkspacePreferences,
} from '@/shared/lib/workspace-settings';

type WorkspaceSettings = WorkspacePreferences;

const STORAGE_KEY = WORKSPACE_SETTINGS_STORAGE_KEY;
const LEGACY_STORAGE_KEY = LEGACY_WORKSPACE_SETTINGS_STORAGE_KEY;
const DEFAULT_SETTINGS: WorkspaceSettings = DEFAULT_WORKSPACE_PREFERENCES;

export const SETTINGS_SECTIONS = [
  { id: 'models', group: 'AI 与工具链', label: '模型连接', description: 'LLM / 多模态 API 与连接诊断', icon: PlugZap },
  { id: 'github', group: '代码平台授权', label: 'GitHub 账户', description: 'OAuth 仓库访问与受控发布授权', icon: GitFork },
  { id: 'gitee', group: '代码平台授权', label: 'Gitee 码云接入', description: '私人令牌加密绑定与 PR 协作', icon: Globe2 },
  { id: 'cli', group: 'AI 与工具链', label: 'CLI 与终端联动', description: '命令行令牌、双域同步与脚本配方', icon: Terminal },
  { id: 'mcp', group: 'AI 与工具链', label: 'MCP 与端侧引擎', description: 'JSON-RPC 2.0 工具链与本地加速', icon: Cpu },
  { id: 'policy', group: '规则与界面偏好', label: '项目专属规则', description: '审阅基线与安全护栏策略', icon: ShieldCheck },
  { id: 'workspace', group: '规则与界面偏好', label: '界面与双语偏好', description: '工作区标识与原文对照保留设置', icon: Settings2 },
] as const;

const sectionGroups = [...new Set(SETTINGS_SECTIONS.map(section => section.group))];
type SettingsSection = (typeof SETTINGS_SECTIONS)[number]['id'];

function isLegacySection(value: string | null) {
  return value === 'plugins' || value === 'review';
}

function resolveSection(value: string | null): SettingsSection {
  if (isLegacySection(value)) return 'workspace';
  return SETTINGS_SECTIONS.find(section => section.id === value)?.id ?? 'models';
}

function readSettings(value: unknown): WorkspaceSettings {
  return parseWorkspacePreferences(value);
}

export function SettingsView({ onNotify }: { onNotify: (message: string) => void }) {
  const searchParams = useSearchParams();
  const [activeSection, setActiveSection] = useState<SettingsSection>(() => resolveSection(searchParams.get('section')));
  const returnTo = safeSettingsReturn(searchParams.get('returnTo'));
  const [settings, setSettings] = useState<WorkspaceSettings>(DEFAULT_SETTINGS);
  const [savedSettings, setSavedSettings] = useState<WorkspaceSettings>(DEFAULT_SETTINGS);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [savedAt, setSavedAt] = useState('');
  const [visited, setVisited] = useState<SettingsSection[]>([activeSection]);
  const activeNavItem = useRef<HTMLButtonElement>(null);

  const selectSection = useCallback((id: SettingsSection, updateUrl = true) => {
    setActiveSection(id);
    setVisited(current => current.includes(id) ? current : [...current, id]);
    if (updateUrl) {
      const url = new URL(window.location.href);
      url.searchParams.set('section', id);
      window.history.replaceState(null, '', url);
    }
  }, []);

  useEffect(() => {
    const settingsPath = window.location.pathname;
    const syncFromLocation = () => {
      // A popstate can leave settings before React unmounts this listener.
      if (window.location.pathname !== settingsPath) return;
      const value = new URLSearchParams(window.location.search).get('section');
      selectSection(resolveSection(value), isLegacySection(value));
    };
    syncFromLocation();
    window.addEventListener('popstate', syncFromLocation);
    return () => window.removeEventListener('popstate', syncFromLocation);
  }, [searchParams, selectSection]);

  useEffect(() => {
    const revealActiveModule = () => {
      if (!window.matchMedia('(max-width: 720px)').matches) return;
      activeNavItem.current?.scrollIntoView({
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
        block: 'nearest',
        inline: 'nearest',
      });
    };
    revealActiveModule();
    window.addEventListener('resize', revealActiveModule);
    return () => window.removeEventListener('resize', revealActiveModule);
  }, [activeSection]);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY) ?? window.localStorage.getItem(LEGACY_STORAGE_KEY);
      if (stored) {
        const parsed = JSON.parse(stored) as { settings?: unknown; savedAt?: unknown };
        const next = readSettings(parsed.settings);
        setSettings(next);
        setSavedSettings(next);
        if (typeof parsed.savedAt === 'string' && !Number.isNaN(Date.parse(parsed.savedAt))) setSavedAt(parsed.savedAt);
      }
    } catch {
      setError('暂时无法读取本地设置。你仍可调整配置，并尝试重新保存。');
    }
    setReady(true);
  }, []);

  const dirty = JSON.stringify(settings) !== JSON.stringify(savedSettings);

  function persist(next: WorkspaceSettings, message: string) {
    if (!next.projectName.trim()) {
      setError('请填写项目显示名，方便识别当前工作区。');
      requestAnimationFrame(() => document.getElementById('sv-project-name')?.focus());
      return;
    }
    const normalized = readSettings(next);
    const timestamp = new Date().toISOString();
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, settings: normalized, savedAt: timestamp }));
      setSettings(normalized);
      setSavedSettings(normalized);
      setSavedAt(timestamp);
      window.dispatchEvent(new Event('repocare-settings-change'));
      setError('');
      onNotify(message);
    } catch {
      setError('保存失败，请检查浏览器是否允许本地存储。当前修改仍保留在页面中。');
      onNotify('本地设置未保存，请检查浏览器存储权限。');
    }
  }

  return (
    <div className="sv-page">
      {returnTo && <Link href={returnTo} className="pa-back">← 返回原任务</Link>}
      <header className="page-heading sv-heading">
        <div>
          <h1>工作区设置</h1>
          <p className="sv-intro">管理模型连接、GitHub / Gitee 平台授权、CLI 终端联动与项目审阅规则。</p>
        </div>
      </header>

      <div className="sv-settings-shell">
        <nav className="sv-module-nav" aria-label="设置模块">
          <div className="sv-nav-list">
            {sectionGroups.map((group, index) => (
              <div key={group} className="sv-nav-group" role="group" aria-labelledby={`sv-group-${index}`}>
                <h2 id={`sv-group-${index}`} className="sv-group-heading">{group}</h2>
                <div className="sv-group-items">
                  {SETTINGS_SECTIONS.filter(section => section.group === group).map(({ id, label, description, icon: Icon }) => (
                    <button
                      key={id}
                      id={`sv-nav-${id}`}
                      ref={activeSection === id ? activeNavItem : undefined}
                      type="button"
                      className={`sv-nav-item${activeSection === id ? ' sv-nav-item-active' : ''}`}
                      aria-pressed={activeSection === id}
                      aria-controls={`sv-panel-${id}`}
                      title={description}
                      onClick={() => selectSection(id)}
                    >
                      <Icon size={16} aria-hidden="true" />
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
          <p className="sv-nav-hint">切换模块保留填写内容，保存后生效。</p>
        </nav>
        <div className="sv-module-content">
          <div className="sv-module-main" id="sv-panel-workspace" hidden={activeSection !== 'workspace'} inert={activeSection !== 'workspace'} role="region" aria-labelledby="sv-nav-workspace">
            <form onSubmit={(event) => { event.preventDefault(); persist(settings, '工作区设置已保存在当前浏览器。'); }}>
              <header className="sv-section-heading">
                <h2>界面与双语偏好</h2>
                <p>所有对外发布操作均强制经过人工确认。</p>
              </header>
              <div className="sv-fields">
                <div className="sv-field">
                  <label htmlFor="sv-project-name">项目显示名</label>
                  <input
                    id="sv-project-name"
                    type="text"
                    value={settings.projectName}
                    onChange={(event) => {
                      const projectName = event.target.value;
                      setSettings(current => ({ ...current, projectName }));
                      setError('');
                    }}
                    maxLength={64}
                    disabled={!ready}
                    autoComplete="off"
                    aria-describedby="sv-project-name-help"
                  />
                  <p id="sv-project-name-help">仅用于本地标识，不会重命名远程仓库。</p>
                </div>
                <div className="sv-field">
                  <label htmlFor="sv-language">内容语言偏好</label>
                  <div className="sv-select-wrap">
                    <Globe2 size={17} aria-hidden="true" />
                    <select
                      id="sv-language"
                      value={settings.language}
                      onChange={(event) => {
                        const language = event.target.value === 'en' ? 'en' : 'zh-CN';
                        setSettings(current => ({ ...current, language }));
                      }}
                      disabled={!ready}
                      aria-describedby="sv-language-help"
                    >
                      <option value="zh-CN">简体中文</option>
                      <option value="en">English</option>
                    </select>
                  </div>
                  <p id="sv-language-help">保存分析与草稿的语言偏好；演示界面仍使用中文。</p>
                </div>
              </div>
              <div className="sv-setting-row sv-original-row">
                <div>
                  <h3 id="sv-original-label">保留原始内容</h3>
                  <p id="sv-original-help">翻译时保留原文，便于核对技术术语、错误信息与代码片段。</p>
                </div>
                <label className="sv-switch">
                  <input
                    type="checkbox"
                    role="switch"
                    checked={settings.keepOriginal}
                    onChange={(event) => {
                      const keepOriginal = event.target.checked;
                      setSettings(current => ({ ...current, keepOriginal }));
                    }}
                    aria-labelledby="sv-original-label"
                    aria-describedby="sv-original-help"
                    disabled={!ready}
                  />
                  <span className="sv-switch-track" aria-hidden="true"><span /></span>
                </label>
              </div>
              <div className="sv-storage-note">
                <Info size={16} aria-hidden="true" />
                <p>以上偏好仅保存在当前浏览器；模型连接独立保存于本机服务端。清除浏览器 Cookie 后将无法访问原会话的模型连接。</p>
              </div>
              {error && <p className="sv-error" role="alert">{error}</p>}
              <footer className="sv-actions">
                <div className="sv-save-state" aria-live="polite">
                  {dirty ? <><span className="sv-unsaved-dot" /> 有未保存的更改</> : <><Check size={15} aria-hidden="true" /> {savedAt ? '设置已保存' : '当前为默认配置'}</>}
                  {savedAt && !dirty && <span className="sv-save-time">{new Date(savedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>}
                </div>
                <div className="sv-action-buttons">
                  <button className="button button-secondary sv-reset-button" type="button" onClick={() => persist(DEFAULT_SETTINGS, '已恢复并保存默认设置。')} disabled={!ready}>
                    <RotateCcw size={15} aria-hidden="true" /> 恢复默认
                  </button>
                  <button className="button button-primary sv-save-button" type="submit" disabled={!ready}>
                    <Save size={15} aria-hidden="true" /> 保存设置
                  </button>
                </div>
              </footer>
            </form>
          </div>
          <div className="sv-module-main" id="sv-panel-github" hidden={activeSection !== 'github'} inert={activeSection !== 'github'} role="region" aria-labelledby="sv-nav-github">{visited.includes('github') && <GithubConnection />}</div>
          <div className="sv-module-main" id="sv-panel-gitee" hidden={activeSection !== 'gitee'} inert={activeSection !== 'gitee'} role="region" aria-labelledby="sv-nav-gitee">{visited.includes('gitee') && <GiteeSettings onNotify={onNotify} />}</div>
          <div className="sv-module-main" id="sv-panel-models" hidden={activeSection !== 'models'} inert={activeSection !== 'models'} role="region" aria-labelledby="sv-nav-models">{visited.includes('models') && <ModelSettings />}</div>
          <div className="sv-module-main" id="sv-panel-policy" hidden={activeSection !== 'policy'} inert={activeSection !== 'policy'} role="region" aria-labelledby="sv-nav-policy">{visited.includes('policy') && <ProjectPolicySettings />}</div>
          <div className="sv-module-main" id="sv-panel-cli" hidden={activeSection !== 'cli'} inert={activeSection !== 'cli'} role="region" aria-labelledby="sv-nav-cli">{visited.includes('cli') && <CliSettings onNotify={onNotify} />}</div>
          <div className="sv-module-main" id="sv-panel-mcp" hidden={activeSection !== 'mcp'} inert={activeSection !== 'mcp'} role="region" aria-labelledby="sv-nav-mcp">{visited.includes('mcp') && <McpSettings />}</div>
        </div>
      </div>
    </div>
  );
}
