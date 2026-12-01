'use client';

import Link from 'next/link';
import {
  useState,
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import {
  ArrowUp,
  FileCode2,
  ImagePlus,
  Mic,
  MicOff,
  Square,
  Volume2,
  X,
} from 'lucide-react';
import type { StudioArtifact, StudioImageAttachment } from '@/contracts/studio';
import { VoiceWaveform } from './voice-waveform';
import "./studio-command-dock.css";

export interface QuickDiagnosticTask {
  id: string;
  label: string;
  prompt: string;
}

export interface StudioCommandDockProps {
  /** 当前模块的快捷任务 */
  quickTasks: QuickDiagnosticTask[];
  /** 指令文本 */
  prompt: string;
  /** 指令文本变更回调 */
  onPromptChange: (value: string) => void;
  /** 输入框占位提示 */
  placeholder?: string;
  /** 是否正在流式执行 */
  running: boolean;
  /** 是否已连接工程上下文 */
  hasProject: boolean;
  /** 附加代码片段 */
  codeSnippet: string;
  onCodeSnippetChange: (value: string) => void;
  /** 多模态图片附件 */
  imageAttachment: StudioImageAttachment | null;
  onRemoveImage: () => void;
  onPickImageFile: (file: File) => void;
  /** 离线零 Token 本地引擎偏好 */
  preferLocalEngine: boolean;
  onPreferLocalEngineChange: (checked: boolean) => void;
  /** 语音听写与播报状态 */
  listening: boolean;
  onToggleListening: () => void;
  speaking: boolean;
  canSpeak: boolean;
  onToggleSpeaking: () => void;
  /** 当前最新生成的交付产物 */
  artifact: StudioArtifact | null;
  /** 启动流式分析 */
  onRun: (overridePrompt?: string) => void;
  /** 中止流式分析 */
  onStop: () => void;
}

export function StudioCommandDock({
  quickTasks,
  prompt,
  onPromptChange,
  placeholder = '输入工程任务，Enter 执行，Shift+Enter 换行',
  running,
  hasProject,
  codeSnippet,
  onCodeSnippetChange,
  imageAttachment,
  onRemoveImage,
  onPickImageFile,
  preferLocalEngine,
  onPreferLocalEngineChange,
  listening,
  onToggleListening,
  speaking,
  canSpeak,
  onToggleSpeaking,
  artifact,
  onRun,
  onStop,
}: StudioCommandDockProps) {
  const [showExtras, setShowExtras] = useState(false);

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    const file = event.dataTransfer.files?.[0];
    if (file) onPickImageFile(file);
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (file) onPickImageFile(file);
    event.target.value = '';
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter' || event.shiftKey) return;
    // Some IMEs clear isComposing before the Enter keydown that confirms a candidate.
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;

    event.preventDefault();
    if (!running && hasProject) {
      onRun();
    }
  }

  const hasExtraAttachment = Boolean(codeSnippet.trim() || imageAttachment || listening);

  return (
    <div
      className={`scd-root ${running ? 'is-running' : ''}`}
      onDragOver={(e) => e.preventDefault()}
      onDrop={handleDrop}
      role="region"
      aria-label="工程任务指令栏"
    >
      <div className="scd-top-row">
        <div className="scd-quick-list" role="group" aria-label="快捷工程任务">
          {quickTasks.map((task) => {
            const isSelected = prompt.trim() === task.prompt.trim();
            return (
              <button
                key={task.id}
                type="button"
                disabled={running || !hasProject}
                className={`scd-quick-chip ${isSelected ? 'is-active' : ''}`}
                onClick={() => onRun(task.prompt)}
              >
                {task.label}
              </button>
            );
          })}
        </div>

        <div className="scd-tools-cluster">
          <label
            className="scd-local-toggle"
            title="使用本地静态规则与 RAG 索引离线分析，无需配置外部模型密钥"
          >
            <input
              type="checkbox"
              checked={preferLocalEngine}
              aria-label="仅用本地静态+RAG引擎（离线零Token）"
              onChange={(e) => onPreferLocalEngineChange(e.target.checked)}
            />
            <span>本地离线分析</span>
          </label>

          <button
            type="button"
            className={`scd-tool-btn ${showExtras || hasExtraAttachment ? 'is-active' : ''}`}
            aria-expanded={showExtras}
            onClick={() => setShowExtras((v) => !v)}
          >
            <FileCode2 size={11.5} aria-hidden="true" />
            <span>{showExtras ? '收起附加项' : '附加代码/截图'}</span>
          </button>

          {artifact && (
            <Link href="/improvements" className="scd-draft-link">
              查看草稿 →
            </Link>
          )}
        </div>
      </div>

      {showExtras && (
        <div className="scd-extra-bar">
          <label
            className="scd-tool-btn"
            title="上传报错截图或架构草图进行联合诊断"
          >
            <ImagePlus size={11.5} aria-hidden="true" />
            <span>上传截图</span>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              className="scd-hidden-file"
              onChange={handleFileChange}
            />
          </label>

          <button
            type="button"
            className={`scd-tool-btn ${listening ? 'is-active' : ''}`}
            aria-pressed={listening}
            onClick={onToggleListening}
          >
            {listening ? <MicOff size={11.5} /> : <Mic size={11.5} />}
            <span>{listening ? '停止语音' : '语音输入'}</span>
          </button>
          {listening && <VoiceWaveform active className="studio-voice-wave" />}

          {canSpeak && (
            <button
              type="button"
              className={`scd-tool-btn ${speaking ? 'is-active' : ''}`}
              onClick={onToggleSpeaking}
            >
              <Volume2 size={11.5} />
              <span>{speaking ? '静音' : '播报结论'}</span>
            </button>
          )}

          <textarea
            className="scd-snippet-textarea"
            value={codeSnippet}
            onChange={(e) => onCodeSnippetChange(e.target.value)}
            placeholder="粘贴报错堆栈或待检查的代码片段"
            aria-label="附加代码片段"
          />
        </div>
      )}

      {imageAttachment && (
        <div className="scd-attachment-row">
          <img src={imageAttachment.dataUrl} alt={imageAttachment.name} />
          <div className="scd-attachment-meta">
            <strong>{imageAttachment.name}</strong>
            <span>{(imageAttachment.sizeBytes / 1024).toFixed(1)} KB</span>
          </div>
          <button
            type="button"
            className="scd-tool-btn"
            onClick={onRemoveImage}
            aria-label="移除图片附件"
          >
            <X size={12} />
          </button>
        </div>
      )}

      <div className="scd-main-bar">
        <textarea
          rows={1}
          className="scd-prompt-input"
          value={prompt}
          onChange={(e) => onPromptChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          aria-label="开发辅助任务指令"
        />

        <div className="scd-submit-group">
          {running && (
            <button type="button" className="scd-tool-btn" onClick={onStop}>
              <Square size={11} /> 停止
            </button>
          )}
          <button
            type="button"
            className="scd-run-btn"
            disabled={running || !hasProject}
            onClick={() => onRun()}
          >
            <ArrowUp size={15} aria-hidden="true" />
            <span>{running ? '分析中…' : '开始流式分析'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
