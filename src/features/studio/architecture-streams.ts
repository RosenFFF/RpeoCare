import * as THREE from 'three';
import { streamCurve, type PlacedFile } from './architecture-space';

export function architectureStreams(links: { from: string; to: string }[], files: PlacedFile[], palette: { line: THREE.Color; accent: THREE.Color; pulse: THREE.Color; glint: THREE.Color }) {
  const byPath = new Map(files.map(file => [file.path, file]));
  const positions: number[] = [], tangents: number[] = [], params: number[] = [], indices: number[] = [];
  links.forEach((link, index) => {
    const source = byPath.get(link.from), target = byPath.get(link.to);
    if (!source || !target || source === target) return;
    const curve = streamCurve(source, target, files);
    const length = curve.getLength(), samples = Math.max(32, Math.ceil(length * 9));
    const offset = positions.length / 3;
    for (let step = 0; step <= samples; step++) {
      const t = step / samples, position = curve.getPointAt(t), tangent = curve.getTangentAt(t);
      for (const side of [-1, 1]) {
        positions.push(...position.toArray()); tangents.push(...tangent.toArray());
        params.push(t, side, index, length);
      }
      if (step) {
        const next = offset + step * 2;
        indices.push(next - 2, next - 1, next, next - 1, next + 1, next);
      }
    }
  });
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('tangentAlong', new THREE.Float32BufferAttribute(tangents, 3));
  geometry.setAttribute('strand', new THREE.Float32BufferAttribute(params, 4));
  geometry.setIndex(indices);
  const uniforms = { screenSize: { value: new THREE.Vector2(1, 1) }, clock: { value: 0 }, moving: { value: 0 }, selected: { value: -1 }, ambient: { value: Math.max(0.25, 0.81 / Math.sqrt(Math.max(1, links.length / 9))) }, lineColor: { value: palette.line }, accentColor: { value: palette.accent }, pulseColor: { value: palette.pulse }, glintColor: { value: palette.glint } };
  const material = new THREE.ShaderMaterial({
    uniforms, transparent: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true,
    vertexShader: `
      attribute vec3 tangentAlong;
      attribute vec4 strand;
      uniform vec2 screenSize;
      uniform float selected;
      varying vec4 path;
      varying float focus;
      void main() {
        vec4 head = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        vec4 next = projectionMatrix * modelViewMatrix * vec4(position + 0.02*tangentAlong, 1.0);
        vec2 tangent = (next.xy / next.w - head.xy / head.w) * screenSize;
        vec2 normal = vec2(-tangent.y, tangent.x) / max(length(tangent), 0.00001);
        focus = 1.0 - step(0.25, abs(selected - strand.z));
        float px = strand.y * mix(7.5, 13.0, focus);
        head.xy += normal * px * 2.0 / screenSize * head.w;
        path = vec4(strand.x, px, strand.z, strand.w);
        gl_Position = head;
      }`,
    fragmentShader: `
      uniform float clock, moving, ambient;
      uniform vec3 lineColor, accentColor, pulseColor, glintColor;
      varying vec4 path;
      varying float focus;
      void main() {
        float lateral = abs(path.y);
        float beat = fract(clock * 1.32 / max(path.w, 2.0) + fract(0.37 + path.z * 0.618));
        float tail = fract(beat - path.x + 1.0);
        float wave = exp(-tail * mix(12.0, 9.0, focus)) * smoothstep(0.0, 0.018, tail) * moving;
        float core = exp(-lateral*lateral / (0.88 + focus*1.95 + wave*1.3));
        float fog = exp(-lateral / (2.0 + wave*1.5 + focus));
        float tipPx = (0.77-path.x) / max(fwidth(path.x), 0.0001);
        float arrow = (1.0-smoothstep(0.32,1.45,abs(lateral - 0.57*tipPx))) * smoothstep(-1.0,0.5,tipPx) * (1.0-smoothstep(5.0+focus*2.0,7.0+focus*2.0,tipPx));
        float outer = exp(-pow((path.y - (3.0+1.8*sin(6.283*path.x))*sin(3.14159*path.x)) / 0.8, 2.0));
        float alpha = core*(0.70+0.23*focus) + fog*(0.055+wave*0.52) + arrow + outer*focus*(0.08+0.39*wave);
        alpha *= mix(ambient, 0.98, focus) + wave*0.31;
        vec3 tint = mix(lineColor, accentColor, focus);
        vec3 light = mix(tint, pulseColor, clamp(wave*1.3 + arrow*0.42,0.0,1.0));
        float bead = (tail - 0.033) * 49.0;
        light = mix(light, glintColor, moving * exp(-bead*bead - lateral*lateral*1.6) * 0.87);
        if (alpha < 0.012) discard;
        gl_FragColor = vec4(light, min(alpha,1.0));
        #include <colorspace_fragment>
      }`,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = 1;
  geometry.computeBoundingBox();
  return { mesh, uniforms, bounds: geometry.boundingBox!, dispose() { geometry.dispose(); material.dispose(); } };
}
