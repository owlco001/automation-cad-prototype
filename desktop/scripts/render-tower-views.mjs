// 缓存塔（缓存机）离线渲染：读 resolveMachineGeometry 的件表，输出轴测/正/侧/俯视与通道细节 PNG。
// 不启动 Electron/Qt、不跑建模内核；纯 CPU 光栅，结果可复现。
// 用法：node --experimental-strip-types scripts/render-tower-views.mjs（输出到 docs/desktop/screenshots/tower）
// 离线渲染缓存塔：直接读 resolveMachineGeometry 的件表，画正投影/轴测 PNG。
// 不启动 Electron/Qt、不跑内核；纯 CPU 光栅，结果可复现。
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { buildBufferTowerDesign } from '../src/machine/model-builders.ts';
import { resolveMachineGeometry } from '../src/machine/machine-geometry.ts';

const OUT = process.env.TOWER_SHOT_DIR
  ? resolve(process.env.TOWER_SHOT_DIR)
  : resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'docs', 'desktop', 'screenshots', 'tower');
mkdirSync(OUT, { recursive: true });

/* ---------------- PNG 编码（RGBA8，filter 0） ---------------- */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))
  ]);
}

/* ---------------- 画布 ---------------- */
class Canvas {
  constructor(width, height, background = [248, 249, 250]) {
    this.w = width; this.h = height;
    this.data = Buffer.alloc(width * height * 4);
    this.fillAll(background);
  }
  fillAll([r, g, b]) {
    for (let i = 0; i < this.data.length; i += 4) {
      this.data[i] = r; this.data[i + 1] = g; this.data[i + 2] = b; this.data[i + 3] = 255;
    }
  }
  blend(x, y, [r, g, b], alpha) {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = (y * this.w + x) * 4;
    const a = alpha / 255;
    this.data[i] = Math.round(this.data[i] * (1 - a) + r * a);
    this.data[i + 1] = Math.round(this.data[i + 1] * (1 - a) + g * a);
    this.data[i + 2] = Math.round(this.data[i + 2] * (1 - a) + b * a);
  }
  /** 扫描线填充多边形（even-odd），可带 1px 描边 */
  polygon(points, color, { alpha = 255, outline = null } = {}) {
    if (points.length < 3) return;
    const ys = points.map((p) => p[1]);
    const y0 = Math.max(0, Math.floor(Math.min(...ys)));
    const y1 = Math.min(this.h - 1, Math.ceil(Math.max(...ys)));
    for (let y = y0; y <= y1; y += 1) {
      const xs = [];
      for (let i = 0; i < points.length; i += 1) {
        const a = points[i]; const b = points[(i + 1) % points.length];
        if ((a[1] <= y && b[1] > y) || (b[1] <= y && a[1] > y)) {
          xs.push(a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]));
        }
      }
      xs.sort((m, n) => m - n);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const xa = Math.max(0, Math.ceil(xs[k]));
        const xb = Math.min(this.w - 1, Math.floor(xs[k + 1]));
        for (let x = xa; x <= xb; x += 1) this.blend(x, y, color, alpha);
      }
    }
    if (outline) {
      for (let i = 0; i < points.length; i += 1) {
        const a = points[i]; const b = points[(i + 1) % points.length];
        const steps = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]));
        for (let s = 0; s <= steps; s += 1) {
          const t = steps === 0 ? 0 : s / steps;
          this.blend(Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), outline, 255);
        }
      }
    }
  }
  save(path) { writeFileSync(path, encodePng(this.w, this.h, this.data)); }
}

/* ---------------- 件表 → 多边形 ---------------- */
const TOWER = {
  kind: 'tower', towers: 1, slotsPerTower: 16, levels: 16, slotsPerLevel: 1, layerPitchMm: 180,
  panel: { lengthMm: 2278, widthMm: 1134, thicknessMm: 35, massKg: 32 },
  inbound: { lengthMm: 2400, widthMm: 1200, beltHeightMm: 900 },
  frame: { material: 'AL6063', sectionMm: 40 }
};
const config = buildBufferTowerDesign({ ...TOWER }).config;
const geometry = resolveMachineGeometry(config).geometry;

const colorOf = (part) => {
  const id = part.id;
  if (part.role === 'workpiece') return [46, 139, 87];
  if (id === 'lift-platform') return [224, 123, 57];
  if (/^tray-\d+-(in|out)$/.test(id) || /^tray-\d+$/.test(id)) return [79, 127, 184];
  if (/^tray-rail-/.test(id)) return [47, 93, 138];
  if (/^tray-roller-/.test(id)) return [107, 123, 140];
  if (/^stop-/.test(id)) return [172, 128, 74];
  if (/^layer-sensor-/.test(id)) return [206, 170, 58];
  if (/^lift-chain-/.test(id)) return [176, 183, 195];
  if (/^lift-post-/.test(id)) return [154, 163, 171];
  if (/^column-/.test(id) || /^top-beam-/.test(id)) return [154, 163, 171];
  if (/belt|pulley|gearmotor|leg-|foot-|cross-|rail-|endplate|guard-/.test(id)) return [140, 143, 147];
  return [120, 124, 130];
};
const shade = (color, factor) => color.map((c) => Math.max(0, Math.min(255, Math.round(c * factor))));

function boxCorners(center, size, rotZ = 0) {
  const [sx, sy, sz] = size;
  const rad = (rotZ * Math.PI) / 180;
  const cos = Math.cos(rad); const sin = Math.sin(rad);
  const pts = [];
  for (const dz of [-sz / 2, sz / 2]) {
    for (const [dx, dy] of [[-sx / 2, -sy / 2], [sx / 2, -sy / 2], [sx / 2, sy / 2], [-sx / 2, sy / 2]]) {
      const x = center[0] + dx * cos - dy * sin;
      const y = center[1] + dx * sin + dy * cos;
      pts.push([x, y, center[2] + dz]);
    }
  }
  return pts; // 0-3 底, 4-7 顶
}
const BOX_FACES = [
  [0, 1, 2, 3], // bottom
  [4, 5, 6, 7], // top
  [0, 1, 5, 4],
  [1, 2, 6, 5],
  [2, 3, 7, 6],
  [3, 0, 4, 7]
];

function cylinderCorners(center, radius, length, axis = 'z', segments = 16) {
  const pts = [];
  for (const half of [-length / 2, length / 2]) {
    for (let i = 0; i < segments; i += 1) {
      const a = (i / segments) * Math.PI * 2;
      const u = Math.cos(a) * radius; const v = Math.sin(a) * radius;
      if (axis === 'z') pts.push([center[0] + u, center[1] + v, center[2] + half]);
      else if (axis === 'x') pts.push([center[0] + half, center[1] + u, center[2] + v]);
      else pts.push([center[0] + u, center[1] + half, center[2] + v]);
    }
  }
  const n = segments;
  const faces = [];
  for (let i = 0; i < n; i += 1) faces.push([i, (i + 1) % n, n + (i + 1) % n, n + i]);
  const top = Array.from({ length: n }, (_, i) => n + i);
  const bottom = Array.from({ length: n }, (_, i) => i);
  faces.push(top); faces.push(bottom);
  return { pts, faces };
}

function partPolygons(part) {
  const center = part.center;
  const shape = part.shape;
  if (shape?.type === 'cylinder') {
    const { pts, faces } = cylinderCorners(center, shape.radius, shape.length, shape.axis ?? 'z');
    return { pts, faces };
  }
  const size = shape?.type === 'box' ? shape.size : shape?.size ?? [10, 10, 10];
  const rot = Number(part.rotationZDeg ?? 0);
  const pts = boxCorners(center, size, rot);
  return { pts, faces: BOX_FACES };
}

/* ---------------- 相机与投影 ---------------- */
function makeView({ eyeDir, up, width, height, bounds, margin = 60, points = null }) {
  const norm = (v) => { const l = Math.hypot(...v); return v.map((c) => c / l); };
  const eye = norm(eyeDir);
  const upN = norm(up);
  const right = norm([
    eye[1] * upN[2] - eye[2] * upN[1],
    eye[2] * upN[0] - eye[0] * upN[2],
    eye[0] * upN[1] - eye[1] * upN[0]
  ]);
  const trueUp = [
    right[1] * eye[2] - right[2] * eye[1],
    right[2] * eye[0] - right[0] * eye[2],
    right[0] * eye[1] - right[1] * eye[0]
  ];
  const project = ([x, y, z]) => ({
    u: x * right[0] + y * right[1] + z * right[2],
    v: x * trueUp[0] + y * trueUp[1] + z * trueUp[2],
    d: x * eye[0] + y * eye[1] + z * eye[2]
  });
  const corners = [];
  if (Array.isArray(points) && points.length > 0) {
    for (const point of points) corners.push(project(point));
  } else {
    for (const x of [bounds.min[0], bounds.max[0]]) {
      for (const y of [bounds.min[1], bounds.max[1]]) {
        for (const z of [bounds.min[2], bounds.max[2]]) corners.push(project([x, y, z]));
      }
    }
  }
  const us = corners.map((p) => p.u); const vs = corners.map((p) => p.v);
  const minU = Math.min(...us); const maxU = Math.max(...us);
  const minV = Math.min(...vs); const maxV = Math.max(...vs);
  const scale = Math.min((width - margin * 2) / (maxU - minU), (height - margin * 2) / (maxV - minV));
  return {
    width, height, scale,
    toScreen: (p) => {
      const q = project(p);
      return [
        margin + (q.u - minU) * scale,
        height - margin - (q.v - minV) * scale
      ];
    },
    // 相机方向指向观察者，深度取负：值越大越远，配合降序排序先画远处（painter's algorithm）
    depth: (p) => -project(p).d
  };
}

function renderViewTo(canvas, parts, view) {
  const faces = [];
  for (const part of parts) {
    const { pts, faces: faceIdx } = partPolygons(part);
    for (const idx of faceIdx) {
      const poly = idx.map((i) => pts[i]);
      const centroid = poly.reduce((acc, p) => [acc[0] + p[0] / poly.length, acc[1] + p[1] / poly.length, acc[2] + p[2] / poly.length], [0, 0, 0]);
      const depth = view.depth(centroid);
      const [a, b, c] = poly;
      const n = [
        (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]),
        (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]),
        (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
      ];
      const nl = Math.hypot(...n) || 1;
      const normal = n.map((v) => v / nl);
      const light = [-0.35, -0.5, 0.8];
      const ll = Math.hypot(...light);
      const lambert = Math.abs((normal[0] * light[0] + normal[1] * light[1] + normal[2] * light[2]) / ll);
      const base = colorOf(part);
      faces.push({
        screen: poly.map(view.toScreen),
        depth: depth + (part.role === 'workpiece' ? -1e6 : 0),
        color: shade(base, 0.55 + 0.6 * lambert),
        outline: shade(base, 0.62),
        alpha: part.role === 'workpiece' ? 235 : 255
      });
    }
  }
  faces.sort((m, n) => n.depth - m.depth);
  for (const face of faces) canvas.polygon(face.screen, face.color, { alpha: face.alpha, outline: face.outline });
}

function renderView(parts, view, { file }) {
  const canvas = new Canvas(view.width, view.height);
  renderViewTo(canvas, parts, view);
  canvas.save(`${OUT}/${file}`);
  return file;
}

/** 抬起姿态：台面沿 +Z 平移 stroke（板不随动，仍是「板走输送机」口径）。 */
function raisedPlatform(parts, strokeMm) {
  return parts.map((part) => (part.id === 'lift-platform'
    ? { ...part, center: [part.center[0], part.center[1], part.center[2] + strokeMm] }
    : part));
}

const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
for (const part of geometry.parts) {
  const shape = part.shape;
  const pts = shape?.type === 'cylinder'
    ? cylinderCorners(part.center, shape.radius, shape.length, shape.axis ?? 'z').pts
    : boxCorners(part.center, shape?.size ?? [1, 1, 1], Number(part.rotationZDeg ?? 0));
  for (const p of pts) {
    for (let axis = 0; axis < 3; axis += 1) {
      bounds.min[axis] = Math.min(bounds.min[axis], p[axis]);
      bounds.max[axis] = Math.max(bounds.max[axis], p[axis]);
    }
  }
}
console.log('parts', geometry.parts.length, 'bounds', JSON.stringify(bounds));

const allPoints = [];
for (const part of geometry.parts) {
  const info = partPolygons(part);
  allPoints.push(...info.pts);
}
const W = 1600; const H = 1000;
const views = [
  { file: 'tower-16-iso.png', eye: [1, -1.15, 0.75], up: [0, 0, 1], width: 1000, height: 1300 },
  { file: 'tower-16-front.png', eye: [0, -1, 0], up: [0, 0, 1], width: 900, height: 1400 },
  { file: 'tower-16-side.png', eye: [-1, 0, 0], up: [0, 0, 1], width: 900, height: 1400 },
  { file: 'tower-16-top.png', eye: [0, 0, 1], up: [0, 1, 0], width: 1400, height: 1000 }
];
for (const view of views) {
  // 俯视去掉工件板：板 2278×1134 会把整张俯视图盖住，结构（托板断口、台面、辊道）反而看不见
  const renderParts = view.file.includes('-top') ? geometry.parts.filter((part) => part.role !== 'workpiece') : geometry.parts;
  const points = view.file.includes('-top') ? [] : allPoints;
  const camera = makeView({
    eyeDir: view.eye, up: view.up,
    width: view.width ?? W, height: view.height ?? H,
    bounds, points: view.file.includes('-top') ? null : points
  });
  console.log('rendered', renderView(renderParts, camera, { file: view.file }));
}

// 抬起姿态：台面升到顶层（行程 = (16-1)×180 = 2700 mm），板仍在第 1 层（板走输送机，不随台面）
{
  const raised = raisedPlatform(geometry.parts, 2700);
  const raisedPoints = [];
  for (const part of raised) raisedPoints.push(...partPolygons(part).pts);
  const camera = makeView({ eyeDir: [1, -1.15, 0.75], up: [0, 0, 1], width: 1000, height: 1300, bounds, points: raisedPoints });
  console.log('rendered', renderView(raised, camera, { file: 'tower-16-iso-lifted.png' }));
}

// 通道细节：前视，只取中心区域（含台面、托板/托条断口、板与层辊）；通道带先画在底层
{
  const parts = geometry.parts;
  const crop = { min: [-560, -700, 840], max: [560, 700, 2200] };
  const camera = makeView({ eyeDir: [0, -1, 0], up: [0, 0, 1], width: 1000, height: 900, bounds: crop, margin: 30 });
  const canvas = new Canvas(1000, 900);
  // 开口带：x ∈ [-180, 180]（360 mm 开口），半透明红，画在几何之前
  const band = [[-180, -700, crop.min[2]], [180, -700, crop.min[2]], [180, -700, crop.max[2]], [-180, -700, crop.max[2]]]
    .map(camera.toScreen);
  canvas.polygon(band, [225, 90, 60], { alpha: 60 });
  renderViewTo(canvas, parts, camera);
  canvas.save(`${OUT}/tower-16-channel-detail.png`);
  console.log('rendered tower-16-channel-detail.png');
}

// 8 层对比图（同一相机、件数不同）
{
  const config8 = buildBufferTowerDesign({ ...TOWER, levels: 8, slotsPerTower: 8 }).config;
  const geometry8 = resolveMachineGeometry(config8).geometry;
  const bounds8 = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (const part of geometry8.parts) {
    const shape = part.shape;
    const pts = shape?.type === 'cylinder'
      ? cylinderCorners(part.center, shape.radius, shape.length, shape.axis ?? 'z').pts
      : boxCorners(part.center, shape?.size ?? [1, 1, 1], Number(part.rotationZDeg ?? 0));
    for (const p of pts) {
      for (let axis = 0; axis < 3; axis += 1) {
        bounds8.min[axis] = Math.min(bounds8.min[axis], p[axis]);
        bounds8.max[axis] = Math.max(bounds8.max[axis], p[axis]);
      }
    }
  }
  const camera = makeView({ eyeDir: [1, -1.15, 0.75], up: [0, 0, 1], width: 1000, height: 1300, bounds: bounds8 });
  console.log('rendered', renderView(geometry8.parts, camera, { file: 'tower-8-iso.png' }), 'parts8', geometry8.parts.length);
}
