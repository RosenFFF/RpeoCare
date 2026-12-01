"use client";

import { useEffect, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";

type Sculpture = ReturnType<typeof import("./brand-scene").createBrandScene>;

export function BrandSculpture() {
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<Sculpture | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const fail = () => { scene.current?.dispose(); scene.current = null; if (!cancelled) setReady(false); };
    import("./brand-scene").then(({ createBrandScene }) => {
      if (cancelled || !host.current) return;
      try { scene.current = createBrandScene(host.current, fail); setReady(true); }
      catch { host.current?.querySelector("canvas")?.remove(); fail(); }
    }).catch(fail);
    return () => { cancelled = true; scene.current?.dispose(); scene.current = null; };
  }, []);
  return <div className="brand-art">
    <div ref={host} className={`brand-art-stage${ready ? " is-ready" : ""}`} role="img" aria-label="开放的银色 C 形缎带，象征对开源创作的照料">
      {!ready && (
        <svg className="brand-art-fallback" viewBox="0 0 360 360" fill="none" aria-hidden="true">
          <defs>
            <linearGradient id="rc-ribbon-outer" x1="58" y1="54" x2="298" y2="306" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#e2e8f0" />
              <stop offset="46%" stopColor="#94a3b8" />
              <stop offset="100%" stopColor="#475569" />
            </linearGradient>
            <linearGradient id="rc-ribbon-inner" x1="96" y1="88" x2="262" y2="274" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#f8fafc" />
              <stop offset="55%" stopColor="#cbd5e1" />
              <stop offset="100%" stopColor="#64748b" />
            </linearGradient>
          </defs>
          <circle cx="180" cy="180" r="126" stroke="currentColor" strokeOpacity="0.09" strokeWidth="1.2" strokeDasharray="4 6" />
          <path
            d="M254 114C236 88 205 72 170 72C113 72 68 119 68 180C68 241 113 288 170 288C206 288 237 271 255 244"
            stroke="url(#rc-ribbon-outer)"
            strokeWidth="34"
            strokeLinecap="round"
          />
          <path
            d="M244 126C229 104 202 90 171 90C123 90 86 129 86 180C86 231 123 270 171 270C203 270 230 255 245 232"
            stroke="url(#rc-ribbon-inner)"
            strokeWidth="12"
            strokeLinecap="round"
          />
          <circle cx="255" cy="115" r="9" fill="#0f766e" fillOpacity="0.82" />
        </svg>
      )}
    </div>
    <div className="brand-art-caption"><span>Open source. With care.</span>{ready && <div><span>拖动，换个角度</span><button type="button" aria-label="复位品牌雕塑" title="复位视角" onClick={() => scene.current?.reset()}><RotateCcw size={15}/></button></div>}</div>
  </div>;
}
