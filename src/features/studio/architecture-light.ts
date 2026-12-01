import * as THREE from 'three';

export function studioReflection(renderer: THREE.WebGLRenderer) {
  const width = 256, height = 128, pixels = new Uint16Array(width * height * 4);
  for (let row = 0; row < height; row++) for (let col = 0; col < width; col++) {
    const lat = (row / height - 0.5) * Math.PI, lon = (col / width - 0.5) * Math.PI * 2;
    const box = (x: number, y: number, w: number, h: number) => {
      const dx = Math.atan2(Math.sin(lon - x), Math.cos(lon - x));
      return Math.exp(-Math.pow(dx / w, 6) - Math.pow((lat - y) / h, 6));
    };
    const key = box(-1.52, 0.79, 0.91, 0.34), rim = box(1.77, 0.12, 0.2, 0.94), strip = box(0.08, -0.42, 0.66, 0.105);
    const sky = 0.13 + 0.21 * (Math.sin(lat) + 1) / 2;
    const softbox = sky + 4.2*key + 2.8*rim + 1.7*strip;
    const channels = [softbox, softbox, softbox, 1];
    channels.forEach((value, channel) => { pixels[(row * width + col) * 4 + channel] = THREE.DataUtils.toHalfFloat(value); });
  }
  const probe = new THREE.DataTexture(pixels, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
  probe.mapping = THREE.EquirectangularReflectionMapping;
  probe.magFilter = probe.minFilter = THREE.LinearFilter;
  probe.needsUpdate = true;
  const baker = new THREE.PMREMGenerator(renderer);
  const target = baker.fromEquirectangular(probe);
  probe.dispose(); baker.dispose();
  return target;
}

export function depthDust() {
  let seed = 29;
  const noise = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const points: number[] = [];
  for (let i = 0; i < 130; i++) {
    points.push((noise() - 0.5) * 28, (noise() - 0.5) * 18, (noise() - 0.5) * 16 - 3);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
  const material = new THREE.PointsMaterial({ size: 0.014, opacity: 0.22, transparent: true, depthWrite: false });
  return { mesh: new THREE.Points(geometry, material), dispose() { geometry.dispose(); material.dispose(); } };
}
