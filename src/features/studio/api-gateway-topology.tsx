'use client';

import { ShieldAlert, ShieldCheck } from 'lucide-react';
import type {
  ExtractedApiEndpoint,
  StudioApiSimulationResponse,
} from '@/contracts/studio';
import "./api-gateway-topology.css";

export interface ApiGatewayTopologyProps {
  endpoints: ExtractedApiEndpoint[];
  activeEndpoint: ExtractedApiEndpoint | null;
  simulationResult: StudioApiSimulationResponse | null;
  simulating: boolean;
  presetKind: 'normal' | 'stress';
  onSelectEndpoint: (ep: ExtractedApiEndpoint) => void;
}

/**
 * HTTP 请求处理链路图（Client ➔ 路由层 ➔ 参数与权限校验 ➔ 业务服务 ➔ 响应状态）：
 * 大字号直观呈现当前调试接口的代码落点与校验拦截状态。
 */
export function ApiGatewayTopology({
  endpoints,
  activeEndpoint,
  simulationResult,
  simulating,
  presetKind,
}: ApiGatewayTopologyProps) {
  const isIntercepted = Boolean(
    simulationResult &&
      simulationResult.status >= 400 &&
      simulationResult.securityVerdict.safe,
  );
  const isBreach = Boolean(simulationResult && !simulationResult.securityVerdict.safe);

  const verdictClass = simulationResult
    ? isBreach ? 'is-err' : isIntercepted ? 'is-warn' : 'is-ok'
    : '';
  const shortSource = activeEndpoint
    ? `${activeEndpoint.sourceFile.split('/').slice(-2).join('/')}:${activeEndpoint.line}`
    : '等待选择接口';
  const routeLabel = activeEndpoint
    ? `${activeEndpoint.method.toUpperCase()} ${activeEndpoint.path}`
    : 'Route Handler';

  return (
    <section className={`agt-root ${verdictClass}`} aria-label="接口请求仿真链路">
      <div className="agt-head">
        <div className="agt-title">
          接口请求处理链路（已识别 {endpoints.length} 个后端路由）
        </div>

        {simulationResult ? (
          <span className="agt-verdict">
            {isBreach ? <ShieldAlert size={15} /> : <ShieldCheck size={15} />}
            <span>
              {simulationResult.securityVerdict.badge} · HTTP {simulationResult.status} ·{' '}
              {simulationResult.durationMs}ms
            </span>
          </span>
        ) : (
          <span className="agt-sub">
            {simulating ? '正在模拟请求…' : '点击路由旁的「模拟请求」，查看参数校验与仿真响应'}
          </span>
        )}
      </div>

      <ol className="agt-flow">
        <li>
          <strong>客户端请求</strong>
          <span>{presetKind === 'stress' ? '边界 / 异常参数' : '标准业务参数'}</span>
        </li>
        <li>
          <strong>路由分发</strong>
          <span className="agt-code">{routeLabel}</span>
        </li>
        <li>
          <strong>参数与权限校验</strong>
          <span className="agt-status">
            {isBreach ? '缺少校验拦截' : isIntercepted ? '已拦截非法请求' : 'Schema / 鉴权检查'}
          </span>
        </li>
        <li className="agt-after-guard">
          <strong>源码实现</strong>
          <span className="agt-code">{shortSource}</span>
        </li>
        <li className="agt-after-guard">
          <strong>{simulationResult ? simulationResult.status : '响应'}</strong>
          <span className="agt-code agt-status">
            {simulationResult ? `${simulationResult.durationMs}ms` : 'JSON'}
          </span>
        </li>
      </ol>
    </section>
  );
}
