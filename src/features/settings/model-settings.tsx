'use client';
import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Copy, Eye, EyeOff, Plus, PlugZap, RefreshCw, Save, ShieldCheck } from 'lucide-react';
import type { ConnectionInput, ModelConnection, ModelSettingsResponse } from '@/contracts/models';
import { connectionName, endpointIdentity, endpointSummary, inferredPreset, modelPresets, protocolLabels, requestEndpoint, sameModelTarget } from '@/shared/lib/model-connection';
import './model-settings.css';

const blank = (): ConnectionInput => ({ name: '', provider: 'custom', protocol: 'openai-completions', baseUrl: '', modelId: '', apiKey: '', keyAction: 'replace', contextWindow: null, maxTokens: null });
async function request<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const value = await response.json().catch(() => ({ error: '服务未返回有效响应，请检查登录状态后重试。' }));
  if (!response.ok) throw new Error(value.error || '请求未完成，请稍后重试。');
  return value as T;
}
const taskLabels: Record<string, string> = { issue: 'Issue 回复', 'issue-triage': 'Issue 分诊', 'issue-triage-repair': '分诊格式修复', 'file-draft': '文档草稿', 'pull-request-review': 'PR 审查' };
function generatedConnectionName(label: string, modelId: string, peers: ModelConnection[]) {
  const base = `${label}${modelId.trim() ? ` · ${modelId.trim()}` : ''}`.slice(0, 80).trim();
  if (!peers.some(item => connectionName(item.name) === connectionName(base))) return base;
  for (let index = 2; ; index++) {
    const suffix = ` · ${index}`;
    const candidate = `${base.slice(0, 80 - suffix.length).trimEnd()}${suffix}`;
    if (!peers.some(item => connectionName(item.name) === connectionName(candidate))) return candidate;
  }
}

export function ModelSettings() {
  const [settings, setSettings] = useState<ModelSettingsResponse | null>(null);
  const [editing, setEditing] = useState<ModelConnection | null>(null), [editorOpen, setEditorOpen] = useState(false);
  const [draft, setDraft] = useState<ConnectionInput>(blank), [baseline, setBaseline] = useState('');
  const [presetId, setPresetId] = useState('custom'), [presetChanged, setPresetChanged] = useState(false), [showKey, setShowKey] = useState(false), [makeDefault, setMakeDefault] = useState(false), [allowDuplicate, setAllowDuplicate] = useState(false);
  const [busy, setBusy] = useState(''), [error, setError] = useState(''), [message, setMessage] = useState('');
  const [removeId, setRemoveId] = useState(''), [defaultId, setDefaultId] = useState(''), [testId, setTestId] = useState('');
  const operationLock = useRef(false), headingRef = useRef<HTMLHeadingElement>(null);
  const preset = modelPresets.find(item => item.id === presetId) || modelPresets.at(-1)!;
  const current = settings?.connections.find(item => item.id === settings.defaultId);
  const peers = (settings?.connections || []).filter(item => item.id !== editing?.id);
  const nameConflict = Boolean(draft.name.trim() && peers.some(item => connectionName(item.name) === connectionName(draft.name)) && (!editing || connectionName(editing.name) !== connectionName(draft.name)));
  const duplicates = peers.filter(item => draft.modelId.trim() && sameModelTarget(item, draft));
  const duplicateRequiresConfirmation = duplicates.length > 0 && (!editing || !sameModelTarget(editing, draft));
  const officialAddressChanged = preset.id !== 'custom' && endpointIdentity(draft.baseUrl,draft.provider) !== endpointIdentity(preset.baseUrl,preset.provider);
  const customBaseRequired = preset.id === 'custom' && (!editing || presetChanged);
  const dirty = editorOpen && JSON.stringify(draft) !== baseline;

  useEffect(() => { let disposed = false; void request<ModelSettingsResponse>('/api/models').then(value => { if (!disposed) setSettings(value); }).catch(cause => { if (!disposed) setError(cause.message); }); return () => { disposed = true; }; }, []);
  useEffect(() => {
    if (!dirty) return;
    const leave = (event: BeforeUnloadEvent) => event.preventDefault();
    const navigate = (event: MouseEvent) => { const target=(event.target as HTMLElement).closest('a[href],button[aria-label^="切换项目："]'); if(target&&!window.confirm('模型表单有未保存修改，仍要离开或切换项目吗？密钥输入不会保存到浏览器缓存。')){event.preventDefault();event.stopPropagation();} };
    window.addEventListener('beforeunload', leave); document.addEventListener('click',navigate,true); return () => {window.removeEventListener('beforeunload', leave);document.removeEventListener('click',navigate,true);};
  }, [dirty]);
  function canSwitch() { return !dirty || window.confirm('表单有未保存修改，仍要放弃并切换吗？'); }
  function edit(item: ModelConnection | null) {
    if (operationLock.current || !canSwitch()) return;
    const value: ConnectionInput = item ? { name: item.name, provider: item.provider, protocol: item.protocol, baseUrl: item.baseUrl, modelId: item.modelId, contextWindow: item.contextWindow ?? null, maxTokens: item.maxTokens ?? null, apiKey: '', keyAction: 'keep' } : blank();
    setEditing(item); setDraft(value); setBaseline(JSON.stringify(value)); setEditorOpen(true); setPresetId(item ? inferredPreset(item) : 'custom'); setPresetChanged(false);
    setAllowDuplicate(false); setMakeDefault(false); setShowKey(false); setError(''); setMessage(''); setRemoveId(''); setDefaultId(''); setTestId('');
    setTimeout(() => headingRef.current?.focus(), 30);
  }
  function closeEditor() {
    if (!canSwitch()) return;
    setEditorOpen(false); setDraft(blank()); setBaseline(''); setEditing(null); setShowKey(false); setAllowDuplicate(false); setPresetChanged(false);
  }
  async function action(name: string, operation: () => Promise<void>) {
    if (operationLock.current) return;
    operationLock.current = true; setBusy(name); setError(''); setMessage('');
    try { await operation(); } catch (cause) { setError(cause instanceof Error ? cause.message : '操作未完成。'); }
    finally { operationLock.current = false; setBusy(''); }
  }
  async function mutate(body: unknown) { const value = await request<ModelSettingsResponse>('/api/models', body); setSettings(value); return value; }
  function field<K extends keyof ConnectionInput>(key: K, value: ConnectionInput[K]) { setDraft(row => ({ ...row, [key]: value })); if (['baseUrl','provider','protocol','modelId'].includes(key)) setAllowDuplicate(false); }
  function keyAction(value: NonNullable<ConnectionInput['keyAction']>) { setDraft(row => ({ ...row, keyAction: value, apiKey: '' })); setShowKey(false); }
  function choosePreset(id: string) {
    const next = modelPresets.find(item => item.id === id)!;
    if (presetId !== id && (draft.modelId || draft.apiKey || editing?.hasKey) && !window.confirm('切换服务类型将清空表单中的模型 ID 和密钥。请填写新服务的凭据。继续切换？')) return;
    setPresetId(id); setPresetChanged(true); setAllowDuplicate(false); setShowKey(false);
    setDraft(row => ({ ...row, provider: next.provider, protocol: next.protocol, baseUrl: next.baseUrl, modelId: '', apiKey: '', keyAction: next.id === 'ollama' ? 'clear' : 'replace' }));
  }
  async function save() {
    if (nameConflict) { setError('已有同名连接。请编辑已有项，或使用其他名称。'); return; }
    if (duplicateRequiresConfirmation && !allowDuplicate) { setError('该接口和模型已有连接。请编辑原连接，或勾选为其他账户新建连接。'); return; }
    if (editing && draft.keyAction === 'keep' && draft.baseUrl.trim().replace(/\/+$/, '') !== editing.baseUrl.trim().replace(/\/+$/, '') && !window.confirm('基础地址已更改。确认将已保存的密钥发送到新地址？如需更换密钥，请取消。')) return;
    if (draft.contextWindow != null && draft.maxTokens != null && draft.maxTokens > draft.contextWindow) { setError('最大输出不能大于填写的上下文长度。'); return; }
    const wasNew = !editing;
    const input = { ...draft, ...(preset.id === 'ollama' && !editing && draft.keyAction === 'replace' && !draft.apiKey?.trim() ? { keyAction: 'clear' as const } : {}), name: draft.name.trim() || generatedConnectionName(preset.label, draft.modelId, peers) };
    const value = await mutate({ action: 'save', input, ...(editing ? { id: editing.id, revision: editing.revision } : {}), makeDefault, allowDuplicate: duplicateRequiresConfirmation && allowDuplicate });
    const id = value.savedId || editing?.id;
    const saved = value.connections.find(item => item.id === id);
    if (!saved) { setError('连接已保存。请刷新列表查看，避免重复创建。'); return; }
    const next: ConnectionInput = { name: saved.name, provider: saved.provider, protocol: saved.protocol, baseUrl: saved.baseUrl, modelId: saved.modelId, contextWindow: saved.contextWindow ?? null, maxTokens: saved.maxTokens ?? null, apiKey: '', keyAction: 'keep' };
    setEditing(saved); setDraft(next); setBaseline(JSON.stringify(next)); setPresetChanged(false); setShowKey(false); setMakeDefault(false); setAllowDuplicate(false);
    setMessage(`${wasNew ? '已创建连接' : '已更新连接'}。${value.defaultId === saved.id ? '该连接为当前默认。' : '已保留原默认设置。'}`);
  }
  return <section className="mc-section" aria-labelledby="ms-heading">
    <header className="mc-heading"><div><h2 id="ms-heading"><PlugZap size={22}/>模型连接</h2><p>管理模型服务、密钥和默认连接。</p></div>{!editorOpen && <button type="button" className="button button-secondary" disabled={!!busy} onClick={() => edit(null)}><Plus size={16}/>新增连接</button>}</header>
    <p className="mc-safety"><ShieldCheck size={16}/>API Key 在本机服务端加密保存，不会回显。保存和设为默认不调用模型。连接测试和 AI 任务可能计费。</p>
    {error && <div className="mc-message error" role="alert">{error}<button type="button" className="button button-secondary" disabled={!!busy} onClick={() => void action('reload', async () => { setSettings(await request('/api/models')); })}><RefreshCw size={14}/>刷新连接列表</button></div>}
    {message && <p className="mc-message" role="status">{message}</p>}
    {!settings && !error && <p role="status">正在读取模型连接…</p>}
    {settings && <>
      <section className="mc-default" aria-label="当前默认模型"><div><span className="mc-caption">AI 任务默认连接</span><h3>{current ? current.name : settings.environmentConfigured ? '服务端环境变量连接' : '未选择默认模型'}</h3><p>{current ? <><code className="mc-value">{current.modelId}</code> · {protocolLabels[current.protocol]} · {endpointSummary(current.baseUrl, current.provider)}</> : settings.environmentConfigured ? '未选择账户默认时使用环境变量。' : '体检仍可运行基础规则；其他 AI 功能需要选择模型。'}</p></div>{current && <button type="button" className="button button-secondary" disabled={!!busy} onClick={() => edit(current)}>编辑默认</button>}</section>
    {editorOpen && <form className="mc-editor" onInvalidCapture={event=>{let details=(event.target as HTMLElement).closest('details');while(details){details.open=true;details=details.parentElement?.closest('details')||null;}}} onSubmit={event=>{event.preventDefault();void action('save',save);}}>
      <header><div>{editing && <span className="mc-caption">连接编号 <code className="mc-value">{editing.id.slice(0,8)}</code> · 配置修订号 <code className="mc-value">{editing.revision}</code></span>}<h3 ref={headingRef} tabIndex={-1}>{editing ? '编辑模型连接' : '新增模型连接'}</h3></div><button type="button" className="mc-text-button" disabled={!!busy} onClick={closeEditor}><ArrowLeft size={15}/>关闭</button></header>
      <fieldset disabled={!!busy}><legend className="mc-sr-only">模型连接配置</legend>
        <div className="mc-fields"><div className="mc-field"><label htmlFor="mc-preset">服务类型</label><select id="mc-preset" value={presetId} onChange={event=>choosePreset(event.target.value)}>{modelPresets.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}</select><p>{preset.id === 'custom' ? '自定义服务需要填写 API 基础地址。' : '服务地址和协议已按预设填写。'}</p></div><div className="mc-field"><label htmlFor="mc-model">模型 ID（必填）</label><input className="mc-value" id="mc-model" required maxLength={160} autoComplete="off" value={draft.modelId} onChange={event=>field('modelId',event.target.value)} placeholder="填写平台提供的模型 ID"/><p>{preset.modelHint}</p></div></div>
        <p className="mc-provider-note">{preset.note}</p>
        {preset.id === 'custom' && <div className="mc-field"><label htmlFor="mc-base">API 基础地址{customBaseRequired ? '（必填）' : '（可选）'}</label><input id="mc-base" type="url" autoComplete="off" required={customBaseRequired} maxLength={1000} value={draft.baseUrl} onChange={event=>field('baseUrl',event.target.value)} placeholder="https://your-provider.example/v1"/><p>填写 HTTPS 根地址，省略接口路径。本机服务可用 HTTP。</p></div>}
        {officialAddressChanged && <p className="mc-duplicate">当前地址与预设不同。请确认地址可信，并使用该平台签发的密钥。</p>}
        <section className="mc-key" aria-label="API 密钥">
          {draft.keyAction === 'replace' ? <div className="mc-field"><label htmlFor="mc-key">{preset.keyLabel}{preset.id === 'ollama' && !editing ? '（可选）' : '（必填）'}</label><div className="mc-key-input"><input id="mc-key" type={showKey?'text':'password'} autoComplete="new-password" required={preset.id !== 'ollama' || Boolean(editing)} maxLength={2000} value={draft.apiKey || ''} onChange={event=>field('apiKey',event.target.value)} placeholder={preset.id === 'ollama' ? '本机服务若启用鉴权再填写' : '粘贴 API Key'}/><button type="button" aria-label={showKey?'隐藏密钥输入':'显示当前输入的密钥'} onClick={()=>setShowKey(value=>!value)}>{showKey?<EyeOff size={17}/>:<Eye size={17}/>}</button></div><p>已保存的密钥不会回显。</p>{editing && <div className="mc-key-actions"><button type="button" className="mc-text-button" onClick={()=>keyAction(editing.hasKey?'keep':'clear')}>{editing.hasKey?'保留已保存密钥':'不使用密钥'}</button>{editing.hasKey && <button type="button" className="mc-text-button danger" onClick={()=>keyAction('clear')}>清除密钥</button>}</div>}</div> : draft.keyAction === 'keep' ? <><p>{editing?.hasKey ? '继续使用已保存的密钥。' : '当前没有已保存密钥。'}</p><div className="mc-key-actions"><button type="button" className="mc-text-button" onClick={()=>keyAction('replace')}>{editing?.hasKey?'更换 API Key':'填写 API Key'}</button>{editing?.hasKey && <button type="button" className="mc-text-button danger" onClick={()=>keyAction('clear')}>清除密钥</button>}</div></> : <><p>{preset.id === 'ollama' ? 'Ollama 通常无需密钥。' : '未配置密钥；远程服务通常需要密钥。'}</p><div className="mc-key-actions">{editing?.hasKey && <button type="button" className="mc-text-button" onClick={()=>keyAction('keep')}>保留已保存密钥</button>}<button type="button" className="mc-text-button" onClick={()=>keyAction('replace')}>{preset.id === 'ollama'?'添加可选密钥':'填写 API Key'}</button></div></>}
        </section>
        {(duplicates.length>0||nameConflict) && <section className="mc-duplicate-editor" aria-label="重复连接提示"><h4>已有相似连接</h4><p>{nameConflict?'已有相同名称。请更新原连接或填写不同名称。':'接口、协议和模型均相同。更换密钥请编辑已有连接。'}</p>{(duplicates.length?duplicates:peers.filter(row=>connectionName(row.name)===connectionName(draft.name))).map(item=><button type="button" className="button button-secondary" key={item.id} onClick={()=>edit(item)}>编辑已有：{item.name} · <code className="mc-value">{item.id.slice(0,8)}</code>{item.id===settings?.defaultId?' · 当前默认':''}</button>)}{duplicateRequiresConfirmation && <label className="mc-checkbox"><input type="checkbox" checked={allowDuplicate} onChange={event=>setAllowDuplicate(event.target.checked)}/>为其他账户或用途新建独立连接，并使用不同名称。</label>}</section>}
        <details className="mc-more-settings"><summary><strong>高级设置</strong><span>连接名称、服务地址、协议与预算</span></summary><div className="mc-more-content">
          <div className="mc-more-fields">
          <div className="mc-field"><label htmlFor="mc-name">连接名称（可选）</label><input id="mc-name" autoComplete="off" maxLength={80} value={draft.name} onChange={event=>field('name',event.target.value)} placeholder={`${preset.label} · ${draft.modelId || '工作账户'}`}/><p>用于区分账户或用途。留空将自动生成名称。</p></div>
          {preset.id !== 'custom' && <div className="mc-field"><label htmlFor="mc-base">API 基础地址</label><input id="mc-base" type="text" autoComplete="off" maxLength={1000} value={draft.baseUrl} onChange={event=>field('baseUrl',event.target.value)} placeholder={preset.baseUrl}/><p>默认使用 {preset.label} 地址。自定义时填写 HTTPS 根地址，本机可用 HTTP。</p></div>}
          <div className="mc-field"><label htmlFor="mc-protocol">请求协议</label><select id="mc-protocol" value={draft.protocol} onChange={event=>field('protocol',event.target.value as ConnectionInput['protocol'])}>{Object.entries(protocolLabels).map(([value,label])=><option value={value} key={value}>{label}</option>)}</select><p>自定义服务请选择平台支持的协议。</p></div>
          <div className="mc-field"><label htmlFor="mc-provider">服务商标识</label><input id="mc-provider" maxLength={80} value={draft.provider} onChange={event=>field('provider',event.target.value)}/><p>预设自动填写；自定义平台通常保留 custom。</p></div>
          </div>
          <section className="mc-token-settings" aria-labelledby="mc-token-heading">
            <h4 id="mc-token-heading">上下文与最大输出</h4><p>留空使用自动模式。清空并保存可重置已有设置。</p>
            <div className="mc-fields">
              <div className="mc-field"><label htmlFor="mc-context">上下文长度（tokens，可留空）</label><input id="mc-context" type="number" value={draft.contextWindow ?? ''} placeholder="自动（模型目录或服务商校验）" onChange={event=>field('contextWindow',event.target.value === '' ? null : Number(event.target.value))}/><p>填写模型支持的上下文长度。实际容量由服务商校验。</p></div>
              <div className="mc-field"><label htmlFor="mc-tokens">最大输出（tokens，可留空）</label><input id="mc-tokens" type="number" value={draft.maxTokens ?? ''} placeholder="自动（按协议）" onChange={event=>field('maxTokens',event.target.value === '' ? null : Number(event.target.value))}/><p>该上限用于 Issue、PR、草稿和体检的单轮请求。推理可能占用输出额度。</p></div>
            </div>
            <button type="button" className="button button-secondary" onClick={()=>setDraft(value=>({...value,contextWindow:null,maxTokens:null}))}>清空两项，使用自动模式</button>
            <p className="mc-token-effective">当前选择：上下文 {draft.contextWindow == null ? '自动 / 未知由服务商校验' : `${draft.contextWindow.toLocaleString('zh-CN')} tokens`}；输出 {draft.maxTokens == null ? draft.protocol === 'anthropic-messages' ? '使用匹配 SDK 目录值；未知模型需填写' : '省略额外上限，由服务商决定默认值' : `${draft.maxTokens.toLocaleString('zh-CN')} tokens`}。</p>
            {draft.protocol === 'anthropic-messages' && draft.maxTokens == null && <p className="mc-duplicate">Anthropic Messages 需要 max_tokens。若 SDK 目录中没有完全匹配的模型，请填写最大输出。</p>}
            <details className="mc-advanced"><summary>请求与输出边界</summary><p>自动模式仍受工作流限制。输入最多 100,000 字符，草稿最多 30,000 字符。普通请求限时 60 秒，分诊、PR 审查和文档生成最多 6 轮、12 次只读工具调用。</p><p>体检内容研判最多 7 轮、18 次工具调用，限时 90 秒。快照分页读取，报告最多 24,000 字符。连接测试限时 25 秒，最多输出 512 tokens。</p></details>
          </section>
          <div className="mc-request-preview"><span>请求路径预览</span><code>{draft.baseUrl.trim() ? requestEndpoint(draft) : '填写 API 基础地址后显示请求路径'}</code><p>仅向对应平台发送它签发的 Key。</p></div>
        </div></details>
        {(settings.connections.length > 0 || editing) && !(settings.defaultId===editing?.id&&!!editing) && <label className="mc-checkbox mc-default-option"><input type="checkbox" checked={makeDefault} onChange={event=>setMakeDefault(event.target.checked)}/>保存后设为默认</label>}
        <p className="mc-note">{!editing&&!settings.connections.length?'首条连接自动成为默认。':settings.defaultId===editing?.id&&editing?'当前默认；保存只更新这份连接。':'不勾选时保留当前默认。'}</p>
        <footer><button type="submit" className="button button-primary" disabled={!!busy||nameConflict||duplicateRequiresConfirmation&&!allowDuplicate}><Save size={15}/>{busy==='save'?'保存中…':editing?'保存修改':'创建连接'}</button>{dirty&&<span>有未保存修改</span>}</footer>
      </fieldset>
    </form>}
      {(settings.connections.length > 0 || !editorOpen) && <><div className="mc-list-heading"><h3>已保存连接 <span>{settings.connections.length} / 10</span></h3><button type="button" className="mc-text-button" disabled={!!busy} onClick={() => void action('reload', async () => { setSettings(await request('/api/models')); })}>刷新</button></div>
      <div className="mc-connections">{!settings.connections.length ? <div className="mc-empty"><p>尚未添加连接。选择服务类型后，填写模型 ID 和密钥即可。</p></div> : settings.connections.map(item => {
        const sameName = settings.connections.filter(row => connectionName(row.name) === connectionName(item.name)).length > 1;
        const sameTarget = settings.connections.filter(row => sameModelTarget(row,item)).length > 1;
        return <article className={`mc-connection ${item.id === settings.defaultId ? 'is-default' : ''}`} key={item.id}>
          <div className="mc-connection-top"><div><strong>{item.name}</strong>{item.id === settings.defaultId && <span className="mc-tag">当前默认</span>}<p><code className="mc-value">{item.modelId}</code> · {protocolLabels[item.protocol]}</p><p className="mc-endpoint">{endpointSummary(item.baseUrl,item.provider)}</p><p>上下文：{item.contextWindow == null ? '自动 / 未知' : `${item.contextWindow.toLocaleString('zh-CN')} tokens`}；最大输出：{item.maxTokens == null ? '自动（按协议）' : `${item.maxTokens.toLocaleString('zh-CN')} tokens`}</p><small>编号 <code className="mc-value">{item.id.slice(0,8)}</code> · 配置修订号 <code className="mc-value">{item.revision}</code> · {item.hasKey ? '密钥已保存（不代表鉴权成功）' : '未保存密钥'}</small></div><span className={`mc-test-state ${item.test?.ok ? 'success' : item.test ? 'failed' : ''}`}>{item.test ? item.test.ok ? '测试通过' : '测试失败' : '未测试'}</span></div>
          {(sameName || sameTarget) && <p className="mc-duplicate"><Copy size={14}/>{sameName ? '存在同名历史连接，请按编号和默认标记区分。' : '相同接口和模型有多份连接。'}不会自动合并或删除；更新密钥请编辑对应连接。</p>}
          {item.test && <p className="mc-test-result">{item.test.message} · <span className="mc-value">{item.test.latencyMs} ms</span></p>}
          <div className="mc-row-actions"><button type="button" className="button button-secondary" disabled={!!busy} onClick={() => edit(item)}>编辑 / 更新密钥</button><button type="button" className="button button-secondary" disabled={!!busy || settings.defaultId === item.id} onClick={() => { setDefaultId(item.id); setRemoveId(''); setTestId(''); }}>设为默认</button><button type="button" className="button button-secondary" disabled={!!busy} onClick={() => { setTestId(item.id); setDefaultId(''); setRemoveId(''); }}>测试连接</button><button type="button" className="mc-text-button danger" disabled={!!busy} onClick={() => { setRemoveId(item.id); setDefaultId(''); setTestId(''); }}>删除</button></div>
          {defaultId === item.id && <div className="mc-confirm"><p>将“{item.name}”（编号 <code className="mc-value">{item.id.slice(0,8)}</code>）用于之后的 AI 任务？{!item.test?.ok && '该配置尚未通过连接测试。'}此操作不发送模型请求。</p><button type="button" className="button button-primary" disabled={!!busy} onClick={() => void action('default', async () => { if (dirty && !canSwitch()) return; await mutate({ action:'default',id:item.id }); setDefaultId(''); setMessage('默认已切换；之后的 AI 任务将使用这份连接。'); })}>确认设为默认</button><button type="button" className="mc-text-button" disabled={!!busy} onClick={() => setDefaultId('')}>取消</button></div>}
          {testId === item.id && <div className="mc-confirm"><p>测试将向 <code className="mc-value">{item.modelId}</code> 发送请求，验证文本响应和工具调用，可能计费。使用已保存的配置修订号 <code className="mc-value">{item.revision}</code>，保留当前默认设置。</p><button type="button" className="button button-primary" disabled={!!busy} onClick={() => void action(`test:${item.id}`, async () => { const result=await request<{connection:ModelConnection}>('/api/models/test',{id:item.id,revision:item.revision}); setSettings(value=>value&&({...value,connections:value.connections.map(row=>row.id===item.id?result.connection:row)})); setTestId(''); setMessage(result.connection.test?.message || '测试已结束。'); })}>{busy === `test:${item.id}` ? '测试中…' : '确认测试（可能计费）'}</button><button type="button" className="mc-text-button" disabled={!!busy} onClick={() => setTestId('')}>取消</button></div>}
          {removeId === item.id && <div className="mc-confirm danger"><p>删除“{item.name}”（编号 <code className="mc-value">{item.id.slice(0,8)}</code>）？{settings.defaultId===item.id ? settings.environmentConfigured ? '它是当前默认，删除后会回退到环境变量连接。' : '它是当前默认，删除后新的 AI 任务将没有默认模型。' : '默认连接不会改变。'}历史报告仍保留。</p><button type="button" className="button button-secondary" disabled={!!busy} onClick={() => void action('delete',async()=>{ if(editing?.id===item.id&&dirty&&!canSwitch())return; await mutate({action:'delete',id:item.id,revision:item.revision}); if(editing?.id===item.id){setEditorOpen(false);setEditing(null);setDraft(blank());setShowKey(false);} setRemoveId('');setMessage('连接已删除，历史任务仍保留。'); })}>确认删除此连接</button><button type="button" className="mc-text-button" disabled={!!busy} onClick={() => setRemoveId('')}>取消</button></div>}
        </article>;
      })}</div></>}
      {settings.defaultId && <details className="mc-advanced"><summary>默认回退策略</summary><p>取消账户默认后，{settings.environmentConfigured ? '会使用服务端环境变量连接。' : '体检只做基础规则；其他 AI 功能需要重新选择模型。'}</p><button type="button" className="button button-secondary" disabled={!!busy} onClick={() => { if(window.confirm('确认取消当前默认模型？不会自动选择另一份已保存连接。')) void action('fallback',async()=>{await mutate({action:'default',id:null});setMessage('已取消账户默认，其他连接没有自动启用。');}); }}>取消账户默认</button></details>}
    </>}

    {!!settings?.recentFailures?.length && <details className="ms-request-diagnostics"><summary>最近模型请求诊断（仅本账户，最多 5 条）</summary><p>历史记录可能缺少失败原因。诊断仅显示摘要，隐藏密钥和原始响应。</p><ul>{settings.recentFailures.map(item=><li key={item.id}><strong>{taskLabels[item.purpose] || item.purpose} · {item.httpStatus?`HTTP ${item.httpStatus}`:item.category}</strong><p>{item.message}</p><small><span className="mc-value">{item.at.replace('T',' ').slice(0,19)} UTC</span> · <span className="mc-value">{(item.durationMs/1000).toFixed(1)} 秒</span> · 配置编号 <code className="mc-value">{item.connectionId.slice(0,8)}</code> / 修订号 <code className="mc-value">{item.connectionRevision}</code> · 诊断 <code className="mc-value">{item.id.slice(0,8)}</code></small></li>)}</ul></details>}
  </section>;
}
