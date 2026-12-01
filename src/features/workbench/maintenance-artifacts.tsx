'use client';
import Link from 'next/link';
import {useMemo, useState} from 'react';
import {parsePatch} from 'diff';
import {ArrowRight,ChevronRight,Download,FileCode2} from 'lucide-react';
import type {AgentArtifact,AgentWorkspaceData,MaintenanceTask} from '@/contracts/agent';
import type {ReproductionJob,ReproductionStep} from '@/contracts/workbench';
import {MaintenanceVerification} from './maintenance-verification';
import {executionFailureLabels,verificationCoverage} from '@/shared/lib/maintenance-verification';
import {planPrerequisites,preflightReadiness,reportPrerequisites,requiresPythonPreflight} from '@/shared/lib/execution-readiness';
import {ExecutionReadiness,PrerequisiteReview} from './maintenance-readiness';

export function EvidenceLinks({task,ids}:{task:MaintenanceTask;ids:string[]}){return <div className="ma-refs">{ids.map(id=><a key={id} href={`#maintenance-${task.id}-${id}`} onClick={()=>{const element=document.getElementById(`maintenance-${task.id}-${id}`);if(element instanceof HTMLDetailsElement){element.open=true;let parent=element.parentElement;while(parent){if(parent instanceof HTMLDetailsElement)parent.open=true;parent=parent.parentElement;}}}}>{task.evidence.find(e=>e.id===id)?.label||id}<ChevronRight size={11}/></a>)}</div>;}
type ArtifactProps={artifact:AgentArtifact;task:MaintenanceTask;data:AgentWorkspaceData;busy:boolean;stale?:boolean;action:(body:unknown)=>Promise<boolean>};
export function MaintenanceArtifact(props:ArtifactProps){return props.artifact.superseded?<details className="ma-history"><summary>历史方案 · {props.artifact.title} · 第 {props.artifact.revision||1} 版</summary><ArtifactBody {...props}/></details>:<ArtifactBody {...props}/>;}
function PairedExecutionBar({artifact,task,jobs,data,busy,historical,action}:{artifact:AgentArtifact;task:MaintenanceTask;jobs:ReproductionJob[];data:AgentWorkspaceData;busy:boolean;historical?:boolean;action:(body:unknown)=>Promise<boolean>}){
  const context=artifact.verification;
  const [requirementIds,setRequirementIds]=useState<string[]>(()=>context?.requirements.map(r=>r.id)||[]);
  const [confirmed,setConfirmed]=useState(false);
  const [environmentConfirmed,setEnvironmentConfirmed]=useState(false);
  if(!context||jobs.length!==2||jobs.some(job=>job.status!=='awaiting-confirmation'))return null;
  const needsPreflight=jobs.some(job=>requiresPythonPreflight(job.plan));
  const preflights=jobs.map(job=>preflightReadiness(job,data.jobs));
  const preflightRunning=preflights.some(item=>item.state==='running');
  const preflightReady=!needsPreflight||(preflights.every(item=>['ready','review'].includes(item.state))&&environmentConfirmed);
  const blockers=jobs.some(job=>planPrerequisites(job).blockers.length>0)||reportPrerequisites(task).blockers.length>0;
  const reviewed=context.requirements.every(req=>requirementIds.includes(req.id));
  const canExecute=!busy&&!historical&&confirmed&&reviewed&&preflightReady&&!blockers&&data.sandboxConfigured&&data.reproductionWorkerOnline&&!['cancelled','queued','running'].includes(task.status);
  return <section className="ma-paired-confirm" aria-label="双版本配对快捷确认">
    <div className="ma-paired-head"><strong>配对单次确认 · 同步执行原版与候选对照</strong><span>一次核对需求与测试，自动将两组隔离任务同时入队</span></div>
    {needsPreflight&&<div className="ma-paired-preflight"><button type="button" className="button button-secondary" disabled={busy||!!historical||!data.sandboxConfigured||!data.reproductionWorkerOnline||preflightRunning||['queued','running','cancelled'].includes(task.status)} onClick={()=>void action({action:'preflight-pair',id:task.id,artifactId:artifact.id,fingerprint:context.fingerprint})}>{preflightRunning?'两版环境检查中…':preflights.every(item=>item.check?.preflight)?'重新检查两版环境':'一键检查两版运行环境'}</button><span>{preflights.every(item=>['ready','review'].includes(item.state))?'两版静态预检已完成，请勾选确认后执行':preflights.some(item=>item.state==='blocked')?'预检发现环境阻塞，请展开下方明细查看':'执行前需先完成静态环境预检'}</span></div>}
    <fieldset className="ma-requirement-confirm"><legend>核对共同需求与原版预期断言（勾选一次同时生效于两版）</legend>{context.requirements.map(requirement=><label key={requirement.id}><input type="checkbox" checked={requirementIds.includes(requirement.id)} onChange={event=>setRequirementIds(current=>event.target.checked?[...current,requirement.id]:current.filter(id=>id!==requirement.id))}/><span>{requirement.text}<small>测试：{requirement.command} · 预期断言：{requirement.failureSignal}</small></span></label>)}</fieldset>
    {needsPreflight&&<label className="ma-confirm"><input type="checkbox" checked={environmentConfirmed} disabled={!preflights.every(item=>['ready','review'].includes(item.state))} onChange={event=>setEnvironmentConfirmed(event.target.checked)}/>我已核对两版环境预检结果及结论范围限制</label>}
    <label className="ma-confirm"><input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/>我已审阅候选补丁与共享测试，同意在断网隔离沙箱中同步执行原版与候选计划</label>
    <button type="button" className="button button-primary" disabled={!canExecute} onClick={()=>void action({action:'confirm-pair',id:task.id,artifactId:artifact.id,fingerprint:context.fingerprint,confirmed:true,requirementIds,...(needsPreflight?{environmentConfirmed:true}:{})})}>一键确认并执行双版对照<ArrowRight size={14}/></button>
  </section>;
}
function patchLineCounts(diff?: string) {
  if (!diff) return null;
  try {
    const hunks = parsePatch(diff).flatMap(file => file.hunks);
    if (!hunks.length) return null;
    let additions = 0;
    let deletions = 0;
    for (const hunk of hunks) {
      for (const line of hunk.lines) {
        if (line.startsWith('+')) additions++;
        if (line.startsWith('-')) deletions++;
      }
    }
    return { additions, deletions };
  } catch {
    // A partial historical diff can still be reviewed and downloaded verbatim.
    return null;
  }
}

function ArtifactBody({artifact,task,data,busy,action,stale}:ArtifactProps){
  const lineCounts = useMemo(() => patchLineCounts(artifact.diff), [artifact.diff]);
  const download=()=>{const url=URL.createObjectURL(new Blob([artifact.diff||''],{type:'text/x-diff;charset=utf-8'}));const link=document.createElement('a');link.href=url;link.download=`repocare-${task.id.slice(0,8)}.patch`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
  const pairedJobs=artifact.jobIds?.map(id=>data.jobs.find(j=>j.id===id)).filter((j):j is ReproductionJob=>Boolean(j))||[];
  const plans=artifact.jobIds?.map((id,index)=>{const job=data.jobs.find(j=>j.id===id);return job?<ExecutionPlan key={`${id}:${job.preflightJobId||''}:${job.prerequisiteReviews?.at(-1)?.reviewedAt||''}`} artifact={artifact} task={task} job={job} historical={artifact.superseded||artifact.verificationStale} label={artifact.verification?(index===0?'原始版本':'应用补丁后'):'复现计划'} data={data} busy={busy} action={action}/>:<p key={id}>执行记录暂不可用</p>;});
  const linkedVerification=artifact.kind==='patch'?task.artifacts.filter(item=>(item.kind==='acceptance'||item.kind==='verification')&&!item.superseded&&item.patchId===artifact.id).at(-1):undefined;
  const linkedRegressed=Boolean(linkedVerification?.verification&&verificationCoverage(linkedVerification.verification,data.jobs,linkedVerification.verificationStale).results.some(r=>r.regressed));
  const promotedIds=artifact.promotedDraftIds||(artifact.draftId?[artifact.draftId]:[]);
  return <article className={`ma-artifact ma-artifact-${artifact.kind}`} id={`maintenance-artifact-${artifact.id}`} tabIndex={-1}>
    {!artifact.verification && <>
      <div className="ma-artifact-heading">
        <div className="ma-artifact-identity">
          <FileCode2 size={18} aria-hidden="true"/>
          <h4>{artifact.kind==='patch'?'候选补丁':artifact.title} <small>第 {artifact.revision||1} 版 · {artifact.files?.length||0} 个文件{artifact.superseded?' · 历史方案':''}</small></h4>
        </div>
        {promotedIds.length>0?<Link className="button button-primary" href={`/improvements?draft=${encodeURIComponent(promotedIds[0])}`}>审阅草稿并创建 PR{promotedIds.length>1?`（${promotedIds.length}）`:''}<ArrowRight size={13}/></Link>:artifact.kind==='patch'&&!artifact.superseded&&!stale?<button type="button" className="button button-secondary" disabled={busy||linkedRegressed||['queued','running','cancelled'].includes(task.status)} onClick={()=>void action({action:'promote-patch',id:task.id,patchId:artifact.id,includeSharedTests:true})}>{linkedRegressed?'存在回归 · 禁止交付':'转入草稿中心'}<ArrowRight size={13}/></button>:null}
        {artifact.kind==='patch'&&<a className="button button-secondary" href={`/api/workbench/agent?id=${task.id}&bundle=${artifact.id}`}><Download size={13} aria-hidden="true"/>PR 证据包</a>}
        {artifact.diff&&<button type="button" onClick={download}><Download size={13} aria-hidden="true"/>下载补丁</button>}
      </div>
      {artifact.diff && <details className="ma-patch-review">
        <summary>审阅文件差异 <small>基于 <code>{(artifact.baseSha||task.commitSha)?.slice(0,10)}</code></small>
          {lineCounts && <small className="ma-patch-counts">新增 {lineCounts.additions} 行 · 删除 {lineCounts.deletions} 行</small>}
        </summary>
        <p>{artifact.title}</p>
        <div className="ma-file-list">{artifact.files?.map(file=><code key={file.path}>{file.created?'新增':'修改'} · {file.path}</code>)}</div>
        <pre tabIndex={0} className="ma-diff">{artifact.diff.split('\n').map((line,i)=><span key={i} className={line.startsWith('+')?'is-add':line.startsWith('-')?'is-remove':''}>{line}{'\n'}</span>)}</pre>
        <p>候选尚未应用或提交，可先执行双版同测试对照，或转入草稿中心审阅创建受控 Draft PR。</p>
      </details>}
      <details className="ma-artifact-sources"><summary>方案引用依据 · {artifact.evidenceIds.length} 项</summary><EvidenceLinks task={task} ids={artifact.evidenceIds}/></details>
    </>}
    {(artifact.kind==='verification'||artifact.kind==='acceptance')&&<MaintenanceVerification artifact={artifact} task={task} jobs={data.jobs} stale={stale||artifact.superseded} busy={busy} action={action}/>}
    {plans?.length ? <details className="ma-plan-review" id={`maintenance-review-${artifact.id}`}><summary>{artifact.verification?'审阅与执行两版计划':'审阅与执行复现计划'}<span>{artifact.jobIds?.filter(id=>data.jobs.some(job=>job.id===id&&job.status==='awaiting-confirmation')).length||0} 组待确认</span></summary><p>先核对候选补丁与共享测试，可使用上方配对单次确认同步启动两组对照，或展开各版本单独核查。查看本区域不会运行代码。</p><PrerequisiteReview key={`${artifact.id}:${task.updatedAt}`} task={task} artifact={artifact} jobs={data.jobs.filter(job=>artifact.jobIds?.includes(job.id))} disabled={busy||!!stale||!!artifact.superseded||!!artifact.verificationStale} action={action}/><PairedExecutionBar artifact={artifact} task={task} jobs={pairedJobs} data={data} busy={busy} historical={stale||artifact.superseded||artifact.verificationStale} action={action}/><div className="ma-execution-grid">{plans}</div></details> : null}
  </article>;
}
function PlanSteps({steps}:{steps:ReproductionStep[]}){
  return <ol className="ma-plan-steps">{steps.map((step,index)=><li key={index}><span>{index+1}</span><div><strong>{step.command||step.path||step.target||step.type}</strong>{step.background&&<small>后台服务</small>}{step.expected&&<p>{step.expected}</p>}{step.type==='create-file'&&<details><summary>查看要写入沙箱的文件内容</summary><pre tabIndex={0}>{step.content}</pre></details>}{step.value&&<p>输入 / 期望值：{step.value}</p>}{step.method&&<p>{step.method} {step.body}</p>}</div></li>)}</ol>;
}
function ExecutionPlan({task,job,label,data,busy,action,historical,artifact}:{artifact:AgentArtifact;task:MaintenanceTask;job:ReproductionJob;label:string;data:AgentWorkspaceData;busy:boolean;action:(body:unknown)=>Promise<boolean>;historical?:boolean}){
  const [confirmed,setConfirmed]=useState(false);
  const [environmentConfirmed,setEnvironmentConfirmed]=useState(false);
  const prerequisites=planPrerequisites(job),preflight=preflightReadiness(job,data.jobs),needsPreflight=requiresPythonPreflight(job.plan);
  const environmentReady=!needsPreflight||(['ready','review'].includes(preflight.state)&&environmentConfirmed);
  const [requirementIds,setRequirementIds]=useState<string[]>([]);
  const reviewed=!job.verification||job.verification.requirements.every(requirement=>requirementIds.includes(requirement.id));
  const waiting=job.status==='awaiting-confirmation';
  const status=waiting?'待确认':job.status==='reproduced'?job.plan.oracle.type==='all-steps-pass'?'计划内命令通过':'命中复现判据':job.status==='not-reproduced'?'未命中判据':({queued:'排队中',running:'执行中',blocked:'环境阻塞',failed:'执行失败',unsafe:'计划被阻止',cancelled:'已取消',draft:'准备中'} as Record<string,string>)[job.status]||job.status;
  return <div className="ma-execution">
    <div><strong>{label}</strong><span>{status}</span></div><p>{job.progress||job.plan.summary}</p>
    <ExecutionReadiness task={task} artifact={artifact} job={job} data={data} disabled={busy||!!historical} action={action}/>
    {job.failureKind&&<p className="ma-notice">{executionFailureLabels[job.failureKind]}。请结合本次阶段与日志核对，不将环境失败作为目标故障。</p>}
    <details><summary>审阅完整计划、环境与风险</summary><p>{job.plan.summary}</p><p>固定提交 <code>{job.commitSha}</code> · 分支 {job.branch} · 独立执行 {job.totalAttempts||3} 次</p>
      <dl className="ma-plan-environment"><dt>环境</dt><dd>{[job.plan.environment.language,job.plan.environment.version,job.plan.environment.os].filter(Boolean).join(' · ')||'未指定'}</dd><dt>依赖</dt><dd>{job.plan.environment.dependencies.join('、')||'未列出额外依赖'}</dd><dt>机器判据</dt><dd><code>{job.plan.oracle.type}: {job.plan.oracle.value}</code></dd><dt>期望</dt><dd>{job.plan.expected}</dd></dl>
      {job.plan.setup.length>0&&<><h5>准备步骤</h5><PlanSteps steps={job.plan.setup}/></>}<h5>验证步骤</h5><PlanSteps steps={job.plan.steps}/>
      {job.plan.risks.length>0&&<div className="ma-plan-risks"><h5>需要注意</h5><ul>{job.plan.risks.map((risk,i)=><li key={i}>{risk}</li>)}</ul></div>}
      {prerequisites.blockers.length>0&&<><h5>执行前置条件</h5><ul>{prerequisites.blockers.map((item,i)=><li key={i}>{item}</li>)}</ul></>}
      <details><summary>查看计划原始数据</summary><pre tabIndex={0}>{JSON.stringify(job.plan,null,2)}</pre></details>
    </details>
    {job.dependencySteps?.length ? <details><summary>依赖准备的实际结果</summary><pre tabIndex={0}>{JSON.stringify(job.dependencySteps,null,2)}</pre></details> : null}
    {waiting&&job.verification&&<fieldset className="ma-requirement-confirm"><legend>逐条核对需求与故障判据</legend>{job.verification.requirements.map(requirement=><label key={requirement.id}><input type="checkbox" checked={requirementIds.includes(requirement.id)} onChange={event=>setRequirementIds(current=>event.target.checked?[...current,requirement.id]:current.filter(id=>id!==requirement.id))}/><span>{requirement.text}<small>原文：{requirement.quote}</small><small>测试：{requirement.command}</small><small>原版预期断言：{requirement.failureSignal}</small></span></label>)}<p>已核对本页补丁 Diff 及两组共同使用的测试内容；同意以这些要求和信号判读本次结果。</p></fieldset>}
    {job.attemptHistory?.length>0&&<details><summary>执行结果与尝试记录</summary><pre tabIndex={0}>{JSON.stringify({status:job.status,attempts:job.attemptHistory,steps:job.verificationSteps},null,2)}</pre></details>}
    {job.artifacts.length>0&&<div className="ma-artifact-downloads">{job.artifacts.map(artifact=><a key={artifact.id} href={`/api/workbench/reproduction/artifacts/${artifact.id}?job=${job.id}`} title={`SHA-256 ${artifact.sha256}`}><Download size={12}/>{artifact.kind}<small>{Math.max(1,Math.round(artifact.size/1024))}KB</small></a>)}</div>}
    {waiting&&<>{needsPreflight&&<label className="ma-confirm"><input type="checkbox" checked={environmentConfirmed} disabled={!['ready','review'].includes(preflight.state)} onChange={event=>setEnvironmentConfirmed(event.target.checked)}/>我已核对本次环境检查、未知项及结论范围限制</label>}<label className="ma-confirm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>我已审阅此计划，同意在隔离环境执行仓库代码</label><button type="button" className="button button-secondary" disabled={busy||historical||!confirmed||!reviewed||!data.sandboxConfigured||!data.reproductionWorkerOnline||!!prerequisites.blockers.length||!!reportPrerequisites(task).blockers.length||!environmentReady||['cancelled','queued','running'].includes(task.status)} onClick={()=>action({action:'confirm',id:task.id,jobId:job.id,confirmed:true,...(needsPreflight?{readinessReview:{preflightId:job.preflightJobId,confirmed:true,prerequisiteReviewedAt:job.prerequisiteReviews?.at(-1)?.reviewedAt}}:{}),...(job.verification?{review:{fingerprint:job.verification.fingerprint,requirementIds}}:{})})}>确认执行此计划<ArrowRight size={14}/></button>{['queued','running'].includes(task.status)&&<small className="ma-execution-note">请等待当前调查结束，再核对并执行此方案。</small>}{(!data.sandboxConfigured||!data.reproductionWorkerOnline)&&<small className="ma-execution-note">需要启用 Docker 沙箱并启动复现 Worker。</small>}{prerequisites.blockers.length>0&&<p className="ma-notice">仍有执行前置条件。请先补齐；仅影响结论范围的条目可在上方逐项人工复核。</p>}</>}
    {!waiting&&!['queued','running'].includes(job.status)&&<button type="button" className="button button-secondary" disabled={busy||!data.workerOnline} onClick={()=>action({action:'message',id:task.id,content:`请用 read_execution 读取执行记录 ${job.id}，根据实际结果继续调查。不要把命令通过等同于全部问题已修复。`})}>读取结果并继续<ArrowRight size={14}/></button>}
  </div>;
}
