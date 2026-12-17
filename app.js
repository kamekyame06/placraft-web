import { Parts, World, isDesk, hasText, onFloor, snap, freePorts, groundAt, norm, rot, toWorld, local, localBottom, localTop, centre, portsFor } from './world.js';
import { net } from './net.js';

const $ = id => document.getElementById(id);
// ネットに置くとき（tools/pack.py）は、絵を 1 つにまとめた pack_*.json から取り出す。手元では 1 枚ずつ読む
const packed = new Map(window.PACKED ? (await Promise.all(window.PACKED.map(f => fetch(f).then(r => r.json())))).flat() : []);
function png(path) {
  const b = packed.get(path);
  if (!b) return path;
  if (b.startsWith('blob:')) return b;
  const u = URL.createObjectURL(new Blob([Uint8Array.from(atob(b), c => c.charCodeAt(0))], { type: 'image/png' }));
  packed.set(path, u);
  return u;
}
const parts = new Parts(await (await fetch('parts.json')).json());
const world = new World();
const cv = $('cv'), ctx = cv.getContext('2d');
const STEP = 0.066, SAVE = 'placraft.web.world', clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const view = { x: 0, z: 0, s: 300 };           // 画面の真ん中の床の位置（m）と、1 m の大きさ（CSS px）
const st = { hold: null, sel: new Set(), touch: matchMedia('(pointer: coarse)').matches, mouse: null, level: 0, deskLock: true, preview: null };
const stats = { layerMs: 0, frameMs: 0, snapMs: 0 };
let W = 0, H = 0, dpr = 1;

// ───────── 部品の絵 ─────────

const imgs = new Map(), tinted = new Map(), shadows = new Map();
function canvas(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }
/** 半分ずつの縮小版。引いた画面では小さい方を描く（軽くて、ちらつかない）。 */
function mipmaps(im) {
  const out = [];
  let w = im.width, h = im.height, src = im;
  for (;;) {
    const c = canvas(w, h);
    c.getContext('2d').drawImage(src, 0, 0, w, h);
    out.push(c); src = c;
    if (Math.max(w, h) < 48) return out;
    w = Math.max(1, w >> 1); h = Math.max(1, h >> 1);
  }
}
/** 絵（読み込み中は null。読めたら描き直す）。 */
function load(file) {
  let e = imgs.get(file);
  if (e) return e.mips;
  imgs.set(file, e = { mips: null });
  const im = new Image();
  im.onload = () => { e.mips = mipmaps(im); dirty(true); };
  im.src = png('parts/' + file + '.png');
  return null;
}
const fileOf = (d, flip) => d.id + (flip && d.imgF ? '.f' : '');
function sprite(d, flip, color) {
  const f = fileOf(d, flip), base = load(f);
  if (!base || !d.paint || !color) return base;
  const key = f + color;
  if (tinted.has(key)) return tinted.get(key);
  const mask = load(f + '.m');
  if (!mask) return base;
  const c = canvas(base[0].width, base[0].height), t = canvas(c.width, c.height), g = c.getContext('2d'), q = t.getContext('2d');
  q.drawImage(mask[0], 0, 0);
  q.globalCompositeOperation = 'multiply'; q.fillStyle = color; q.fillRect(0, 0, t.width, t.height);
  q.globalCompositeOperation = 'destination-in'; q.drawImage(mask[0], 0, 0);
  g.drawImage(base[0], 0, 0); g.drawImage(t, 0, 0);
  const m = mipmaps(c);
  tinted.set(key, m);
  return m;
}
// ふちの線（外のふち・溝のふち）。PDF 書き出しと同じく、どの大きさで見ても同じ細さで引く
const edgeLines = await (await fetch('lines.json')).json(), edgePaths = new Map();
function edges(key) {
  if (edgePaths.has(key)) return edgePaths.get(key);
  const a = edgeLines[key];
  let q = null;
  if (a) { q = new Path2D(); for (let i = 0; i < a.length; i += 4) { q.moveTo(a[i] / 1e4, a[i + 1] / 1e4); q.lineTo(a[i + 2] / 1e4, a[i + 3] / 1e4); } }
  edgePaths.set(key, q);
  return q;
}
/** 浮いている部品の影（形をそのまま黒く）。 */
function shadow(d, flip) {
  const key = fileOf(d, flip);
  if (shadows.has(key)) return shadows.get(key);
  const b = load(key);
  if (!b) return null;
  const c = canvas(b[0].width, b[0].height), g = c.getContext('2d');
  g.drawImage(b[0], 0, 0); g.globalCompositeOperation = 'source-in'; g.fillStyle = '#000'; g.fillRect(0, 0, c.width, c.height);
  const m = mipmaps(c);
  shadows.set(key, m);
  return m;
}

// ───────── 描く ─────────

/** 真上の絵の範囲（部品の中、裏返しは裏返した後）[x0, z0, x1, z1]。 */
const box = (d, flip) => (flip && d.imgF) || d.img || [d.min.x, d.min.z, d.max.x, d.max.z];
const partScale = p => hasText(p.part) ? (p.size === 2 ? 1.6 : p.size === 3 ? 2.5 : 1) : 1;
const topOf = (p, d) => p.y + localTop(d, p.flip), baseOf = (p, d) => p.y + localBottom(d, p.flip);

/** 部品 p を g に描く。v = 見ている所、cx, cy = その真ん中の画面の点、ratio = CSS px あたりの画素。 */
function drawPart(g, v, cx, cy, ratio, p, d, alpha = 1) {
  const b = box(d, p.flip), sx = cx + (p.x - v.x) * v.s, sy = cy - (p.z - v.z) * v.s, a = p.yaw * Math.PI / 180;
  const w = (b[2] - b[0]) * v.s, h = (b[3] - b[1]) * v.s, x0 = b[0] * v.s, y0 = -b[3] * v.s;
  if (hasText(d.id) || !d.img) {
    g.save(); g.globalAlpha = alpha; g.translate(sx, sy); g.rotate(a);
    if (hasText(d.id)) drawText(g, v, p, d);
    else { g.fillStyle = p.color || d.main || '#b8b8b8'; g.strokeStyle = '#52381f'; g.lineWidth = Math.max(1, v.s * 0.008); g.fillRect(x0, y0, w, h); g.strokeRect(x0, y0, w, h); }
    g.restore();
    return;
  }
  const mips = sprite(d, p.flip, p.color);
  if (!mips) return;
  const need = Math.max(w, h) * ratio;
  let i = 0;
  while (i + 1 < mips.length && Math.max(mips[i + 1].width, mips[i + 1].height) >= need) i++;
  g.save(); g.globalAlpha = alpha; g.translate(sx, sy); g.rotate(a); g.drawImage(mips[i], x0, y0, w, h);
  const line = v.s >= 40 && edges(fileOf(d, p.flip));
  if (line) {
    g.scale(v.s, -v.s); g.lineCap = 'round'; g.lineWidth = Math.min(1.2, v.s * 0.0029) / v.s;
    g.strokeStyle = 'rgba(0,0,0,.55)';   // 部品の色 × 0.45 と同じ
    g.stroke(line);
  }
  g.restore();
  drawSlope(g, v, sx, sy, a, p, d, alpha);
}

/** 坂の線路の真ん中を通る曲線（低い端 → 高い端、m）。坂でなければ null。 */
const slopes = new Map();
function slopeOf(d, flip) {
  const key = fileOf(d, flip);
  if (slopes.has(key)) return slopes.get(key);
  const q = d.kind === 'track' ? [...portsFor(d, flip)].sort((m, n) => m.pos.y - n.pos.y) : [];
  let c = null;
  if (q.length === 2 && q[1].pos.y - q[0].pos.y > 0.002) {
    const [m, n] = q, len = Math.hypot(n.pos.x - m.pos.x, n.pos.z - m.pos.z);
    const inner = o => { const t = o.yaw * Math.PI / 180; return [o.pos.x - Math.sin(t) * len / 3, o.pos.z - Math.cos(t) * len / 3]; };
    c = { len, pts: [[m.pos.x, m.pos.z], inner(m), inner(n), [n.pos.x, n.pos.z]] };
  }
  slopes.set(key, c);
  return c;
}
/** 坂の印: 低い側を暗く、矢印は上る向き、寄ったら高い端に「上」。 */
function drawSlope(g, v, sx, sy, a, p, d, alpha) {
  const c = v.s >= 60 && slopeOf(d, p.flip);
  if (!c) return;
  const P = c.pts.map(([x, z]) => [x * v.s, -z * v.s]), at = t => {
    const u = 1 - t, w = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t], e = [u * u, 2 * u * t, t * t];
    return { x: P.reduce((m, q, i) => m + q[0] * w[i], 0), y: P.reduce((m, q, i) => m + q[1] * w[i], 0),
      a: Math.atan2(e.reduce((m, k, i) => m + k * (P[i + 1][1] - P[i][1]), 0), e.reduce((m, k, i) => m + k * (P[i + 1][0] - P[i][0]), 0)) };
  };
  g.save(); g.globalAlpha = alpha; g.translate(sx, sy); g.rotate(a);
  const gr = g.createLinearGradient(...P[0], ...P[3]);
  gr.addColorStop(0, 'rgba(0,0,0,.45)'); gr.addColorStop(1, 'rgba(0,0,0,0)');
  g.strokeStyle = gr; g.lineWidth = 0.038 * v.s; g.lineCap = 'butt';
  g.beginPath(); g.moveTo(...P[0]); g.bezierCurveTo(...P[1], ...P[2], ...P[3]); g.stroke();
  const h = Math.max(4, 0.009 * v.s), label = v.s >= 250, n = Math.max(1, Math.floor(c.len * v.s / Math.max(h * 4, 0.05 * v.s)));
  g.lineCap = g.lineJoin = 'round';
  for (let i = 0; i < n; i++) {
    const q = at((i + .5) / n);
    g.save(); g.translate(q.x, q.y);
    if (label && i === n - 1) {
      g.rotate(-a); g.font = `700 ${h * 2}px system-ui,"Hiragino Sans","Noto Sans JP",sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.strokeStyle = '#000c'; g.lineWidth = h * .5; g.strokeText('上', 0, 0); g.fillStyle = '#fff'; g.fillText('上', 0, 0);
    } else {
      g.rotate(q.a); g.beginPath(); g.moveTo(-h * .5, -h); g.lineTo(h * .5, 0); g.lineTo(-h * .5, h);
      g.strokeStyle = '#000b'; g.lineWidth = Math.max(4, h * .8); g.stroke(); g.strokeStyle = '#fff'; g.lineWidth = Math.max(2, h * .4); g.stroke();
    }
    g.restore();
  }
  g.restore();
}

/** 床（机の上なら机）から浮いている高さ。坂は両端のまん中。 */
function lift(p, d) {
  const q = d.kind === 'track' ? portsFor(d, p.flip) : [];
  return (q.length ? p.y + q.reduce((t, o) => t + o.pos.y, 0) / q.length : baseOf(p, d)) - ground(p, d);
}
/** 浮いている部品の下じき: 濃い影と、地図の立体交差のような太いふち（1 段上は白、2 段上からはオレンジ）。坂は低いほど薄い。 */
function drawUnder(g, v, cx, cy, p, d, alpha) {
  const up = hasText(d.id) || !d.img || isDesk(d) ? 0 : lift(p, d);
  if (up < 0.012) return;
  const b = box(d, p.flip), sx = cx + (p.x - v.x) * v.s, sy = cy - (p.z - v.z) * v.s, a = p.yaw * Math.PI / 180;
  const sh = v.s >= 40 && shadow(d, p.flip), line = d.kind !== 'pier' && edges(fileOf(d, p.flip));
  if (sh) {
    const k = Math.min(up, 0.5) * 0.45 * v.s, w = (b[2] - b[0]) * v.s, h = (b[3] - b[1]) * v.s;
    let i = 0;
    while (i + 1 < sh.length && Math.max(sh[i + 1].width, sh[i + 1].height) >= Math.max(w, h)) i++;
    g.save(); g.globalAlpha = 0.4 * alpha; g.translate(sx + k, sy + k); g.rotate(a); g.drawImage(sh[i], b[0] * v.s, -b[3] * v.s, w, h); g.restore();
  }
  if (line) {
    g.save(); g.globalAlpha = alpha * Math.min(1, up / 0.06); g.translate(sx, sy); g.rotate(a); g.scale(v.s, -v.s);
    g.lineCap = g.lineJoin = 'round'; g.lineWidth = 2 * Math.max(0.007, 1.5 / v.s); g.strokeStyle = up > 0.1 ? '#ff9f2e' : '#fff';
    g.stroke(line); g.restore();
  }
}

/** 横書きの行に分ける（改行と、文字がいちばん大きくなる折り返し。PC 版の FlagLook.Rows と同じ）。size = 全角 1 文字の大きさ（m）。 */
const wide = l => { let n = 0; for (const c of l) n += c.charCodeAt(0) < 0x2e80 ? 1 : 2; return n; };
function rowsOf(text, w, h) {
  const lines = text.split('\n'), longest = Math.max(1, ...lines.map(wide)), word = c => /[a-z0-9]/i.test(c);
  let best = longest, size = 0;
  for (let per = 1; per <= longest; per++) {
    const s = Math.min(2 * w / per, h / lines.reduce((n, l) => n + Math.max(1, Math.ceil(wide(l) / per)), 0));
    if (s > size + 1e-6) { size = s; best = per; }
  }
  const rows = [];
  for (const l of lines) {
    let row = '', used = 0;
    for (const c of l) {
      const cw = wide(c);
      if (used + cw > best && row) {
        let cut = row.length;
        if (word(c)) { let k = row.length; while (k > 0 && word(row[k - 1])) k--; if (k > 0) cut = k; }
        rows.push(row.slice(0, cut).trimEnd()); row = row.slice(cut); used = wide(row);
      }
      if (!row && c === ' ') continue;
      row += c; used += cw;
    }
    rows.push(row);
  }
  return { rows, size };
}
const FONT = 'system-ui,"Hiragino Sans","Noto Sans JP",sans-serif';
/** 床に貼った文字（部品の向きに寝かせる。PC 版の FlagLook.LabelText と同じ大きさ・場所）。 */
function drawFloorText(g, v, p) {
  const k = partScale(p) * v.s, w = 0.194, h = 0.06, { rows, size } = rowsOf(p.text || '（文字）', w, h), s = size * (p.size === 1 ? 0.6 : 1) * k;
  if (s < 2) return;
  if (p.bg && p.text) {
    const bw = Math.min(0.2 * k, (Math.max(1, ...rows.map(wide)) * .5 + .5) * s), bh = Math.min(0.066 * k, (rows.length + .25) * s);
    g.fillStyle = p.bg; g.fillRect(-bw / 2, -bh / 2, bw, bh);
  }
  g.font = `400 ${s * .86}px ${FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillStyle = p.text ? p.color || '#1a1a1f' : '#0007';
  rows.forEach((l, i) => g.fillText(l, 0, (i - (rows.length - 1) / 2) * s));
}
/** 旗・文字。旗の文字は真上から読めないので、名札として画面に平らに出す。 */
const labels = new Map();   // 名札の範囲（m、床の向き）。名札を狙っても選べるように
function drawText(g, v, p, d) {
  if (d.id !== 'flag_nobori') return drawFloorText(g, v, p);
  const k = partScale(p) * v.s;
  g.fillStyle = '#3f444c';
  g.beginPath(); g.arc(0, 0, 0.02 * k, 0, 7); g.fill();
  g.rotate(-p.yaw * Math.PI / 180);
  const lines = (p.text || '旗').split('\n'), px = (p.size === 1 ? 0.028 : 0.045) * k;
  if (px < 3) return;
  g.font = `600 ${px}px ${FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle';
  const w = Math.max(...lines.map(l => g.measureText(l).width)) + px * .6, h = lines.length * px * 1.2 + px * .3, y0 = -h - 0.024 * k;
  if (p.id) labels.set(p.id, { w: w / v.s, h: h / v.s, y: y0 / v.s });
  const back = p.color || '#faf5e6', n = parseInt(back.slice(1), 16);
  const dark = (n >> 16) * .299 + (n >> 8 & 255) * .587 + (n & 255) * .114 < 128;
  g.fillStyle = back; g.fillRect(-w / 2, y0, w, h); g.strokeStyle = '#0006'; g.lineWidth = 1; g.strokeRect(-w / 2, y0, w, h);
  g.fillStyle = p.text ? p.ink || (dark ? '#fff' : '#14141a') : '#0007';
  lines.forEach((l, i) => g.fillText(l, 0, y0 + px * .15 + (i + .5) * px * 1.2));
}

function drawFloor(g, v, w, h) {
  const X = x => w / 2 + (x - v.x) * v.s, Y = z => h / 2 - (z - v.z) * v.s, n = world.venue;
  const edge = () => { g.beginPath(); for (let i = 0; i < n.length; i += 2) g.lineTo(X(n[i]), Y(n[i + 1])); g.closePath(); };
  g.fillStyle = '#80857f'; g.fillRect(0, 0, w, h);
  g.save(); edge(); g.fillStyle = '#b09e80'; g.fill(); g.clip();
  const grid = (step, col, lw) => {
    g.strokeStyle = col; g.lineWidth = lw; g.beginPath();
    for (let i = Math.ceil((v.x - w / 2 / v.s) / step); i * step < v.x + w / 2 / v.s; i++) { g.moveTo(X(i * step), 0); g.lineTo(X(i * step), h); }
    for (let i = Math.ceil((v.z - h / 2 / v.s) / step); i * step < v.z + h / 2 / v.s; i++) { g.moveTo(0, Y(i * step)); g.lineTo(w, Y(i * step)); }
    g.stroke();
  };
  if (v.s > 70) grid(0.1, '#a08e70', 1);
  if (v.s > 8) grid(1, '#827056', Math.max(1, v.s * 0.006));
  g.restore();
  edge(); g.strokeStyle = '#6b5c4d'; g.lineWidth = Math.max(2, v.s * 0.02); g.stroke();
}

// 机に載っている部品は、机の高さを「床」とみなす
const groundCache = new Map();
let groundVer = -1, desks = [];
function ground(p, d) {
  if (groundVer !== world.version) {
    groundVer = world.version; groundCache.clear();
    desks = [...world.items.values()].map(q => [q, parts.get(q.part)]).filter(([, e]) => isDesk(e));
  }
  if (!desks.length || isDesk(d)) return 0;
  if (groundCache.has(p.id)) return groundCache.get(p.id);
  const c = toWorld(p, local(d, centre(d), p.flip));
  let y = 0;
  for (const [q, e] of desks) {
    const l = rot(-q.yaw, { x: c.x - q.x, y: 0, z: c.z - q.z });
    if (l.x >= e.min.x && l.x <= e.max.x && l.z >= e.min.z && l.z <= e.max.z && q.y + e.max.y <= baseOf(p, d) + 0.001) y = Math.max(y, q.y + e.max.y);
  }
  groundCache.set(p.id, y);
  return y;
}
/** 高さの階: 1 = 床、2 = 1 段上（66 mm）、3 = 2 段上 … */
const levelAt = y => Math.max(1, 1 + Math.round(y / STEP));
/** 部品がある階 [下, 上]。坂は両端の高さが違うので、どちらの階にも出す。 */
function levels(p, d) {
  const g = ground(p, d), ys = d.kind === 'track' ? portsFor(d, p.flip).map(q => p.y + q.pos.y - g) : [];
  return ys.length ? [levelAt(Math.min(...ys)), levelAt(Math.max(...ys))] : Array(2).fill(levelAt(baseOf(p, d) - g));
}
const onLevel = (p, d) => { if (!st.level || isDesk(d)) return true; const [a, b] = levels(p, d); return a <= st.level && st.level <= b; };

let sorted = [], sortedVer = -1;
/** 下から上の順（上のものほど後に描く・先に選ぶ）。 */
function order() {
  if (sortedVer === world.version) return sorted;
  sortedVer = world.version;
  sorted = [...world.items.values()].map(p => {
    const d = parts.get(p.part), b = box(d, p.flip);
    const r = Math.hypot(Math.max(Math.abs(b[0]), Math.abs(b[2])), Math.max(Math.abs(b[1]), Math.abs(b[3]))) * partScale(p);
    const flag = p.part === 'flag_nobori';   // 旗の名札はいちばん上。床の文字は床の高さ
    // 上から見た範囲 [x0, z0, x1, z1]（ふち・右下へずれる影の分を足す）
    const k = partScale(p), q = [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]].map(([x, z]) => toWorld(p, { x: x * k, y: 0, z: z * k }));
    const e = flag ? 1 : 0.015, sh = hasText(p.part) || isDesk(d) ? 0 : clamp(topOf(p, d), 0, 0.5) * 0.45;
    const at = [Math.min(...q.map(o => o.x)) - e, Math.min(...q.map(o => o.z)) - e - sh, Math.max(...q.map(o => o.x)) + e + sh, Math.max(...q.map(o => o.z)) + e];
    return { p, d, at, top: topOf(p, d) + (flag ? 10 : 0), r: flag ? r + 1 : r };
  }).sort((a, b) => a.top - b.top);
  return sorted;
}

// 床と部品は、画面よりひと回り大きい 1 枚の絵に描いておく。動かす間は貼り直すだけなので、部品が何千個でも軽い。
// 端に近づいたら、絵をずらして新しく見える帯だけを描き足す
const newLayer = () => canvas(1, 1).getContext('2d', { alpha: false });
const MARGIN = 1.4;
let lg = newLayer(), spare = newLayer();
let lv = null, layerDirty = true, timer = 0, frame = 0, cssW = 0, cssH = 0, lastFull = 0, cost = 0;
/** 絵のうち、左上 (x, y)・幅 w・高さ h（CSS px）の所だけを描く。 */
function paint(x, y, w, h) {
  const r = lg.canvas.width / cssW;
  lg.setTransform(r, 0, 0, lg.canvas.height / cssH, 0, 0);
  lg.save(); lg.beginPath(); lg.rect(x, y, w, h); lg.clip();
  drawFloor(lg, lv, cssW, cssH);
  const mx = lv.x + (x + w / 2 - cssW / 2) / lv.s, mz = lv.z - (y + h / 2 - cssH / 2) / lv.s, hw = w / 2 / lv.s, hh = h / 2 / lv.s;
  // 同じ高さのものはまとめて、下じき（影と太いふち）を先に描く。つながった線路の継ぎ目に、ふちが乗らない
  let group = [], from = 0;
  const flush = () => {
    for (const o of group) drawUnder(lg, lv, cssW / 2, cssH / 2, o.p, o.d, o.alpha);
    for (const o of group) drawPart(lg, lv, cssW / 2, cssH / 2, r, o.p, o.d, o.alpha);
    group = [];
  };
  for (const { p: have, d, at, top } of order()) {
    const p = st.preview?.id === have.id ? st.preview : have;   // 文字の窓で選んでいる途中の見た目
    if (p === have && (at[0] > mx + hw || at[2] < mx - hw || at[1] > mz + hh || at[3] < mz - hh) || st.hold?.moving === p.id) continue;
    if (group.length && top - from > 0.03) flush();
    if (!group.length) from = top;
    group.push({ p, d, alpha: onLevel(p, d) ? 1 : 0.15 });
  }
  flush();
  lg.restore();
}
function drawLayer() {
  const t = performance.now();
  cssW = Math.ceil(W * MARGIN); cssH = Math.ceil(H * MARGIN);
  const r = Math.min(dpr, Math.sqrt(12e6 / (cssW * cssH)));   // iPhone のキャンバスの上限（約 1600 万画素）より小さく
  const w = Math.round(cssW * r), h = Math.round(cssH * r);
  for (const { canvas: c } of [lg, spare]) if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  lv = { ...view };
  paint(0, 0, cssW, cssH);
  layerDirty = false; lastFull = t;
  stats.layerMs = performance.now() - t;
  requestAnimationFrame(() => { cost = performance.now() - t; });   // 次の画面が出るまで = 絵を出す側の時間も入る
}
/** 絵の端までこれより近づいたら、ずらす（CSS px）。 */
const near = () => Math.min(W, H) * (MARGIN - 1) / 8;
/** 絵を今見ている所までずらし、新しく見える帯だけ描く。遠ければ全部描き直す。 */
function slideLayer(restX, restY) {
  const t = performance.now(), c = lg.canvas, rx = c.width / cssW, ry = c.height / cssH;
  // 端に近い向きだけずらす（斜めに動かしても、描き足す帯は 1 本で済むことが多い）。画素ちょうどでずらすので、ぼけない
  const dx = restX < near() ? Math.round((view.x - lv.x) * lv.s * rx) : 0, dy = restY < near() ? Math.round((lv.z - view.z) * lv.s * ry) : 0;
  if (Math.abs(dx) > c.width * .6 || Math.abs(dy) > c.height * .6) return drawLayer();
  spare.setTransform(1, 0, 0, 1, 0, 0);
  spare.drawImage(c, -dx, -dy);
  [lg, spare] = [spare, lg];
  lv = { ...lv, x: lv.x + dx / rx / lv.s, z: lv.z - dy / ry / lv.s };
  const aw = Math.abs(dx) / rx, ah = Math.abs(dy) / ry;
  if (dx) paint(dx > 0 ? cssW - aw : 0, 0, aw, cssH);
  if (dy) paint(0, dy > 0 ? cssH - ah : 0, cssW, ah);
  stats.slideMs = performance.now() - t;
}
function dirty(all) { if (all === true) layerDirty = true; if (!frame) frame = requestAnimationFrame(draw); }

const unproject = (x, y) => ({ x: view.x + (x - W / 2) / view.s, z: view.z - (y - H / 2) / view.s });
const project = p => [W / 2 + (p.x - view.x) * view.s, H / 2 - (p.z - view.z) * view.s];
/** 狙っている床の点: タッチは画面の真ん中の十字、マウスは指している所。 */
const aim = () => st.touch ? { x: view.x, z: view.z } : st.mouse ? unproject(st.mouse.x, st.mouse.y) : null;

/** 見ている所は会場＋まわり 2 m から出ない（PC 版の VenueView と同じ。PC 版で行けない所に部品を置けてしまわないように）。 */
function keepInside() {
  const n = world.venue, xs = n.filter((_, i) => i % 2 === 0), zs = n.filter((_, i) => i % 2 === 1);
  view.x = clamp(view.x, Math.min(...xs) - 2, Math.max(...xs) + 2); view.z = clamp(view.z, Math.min(...zs) - 2, Math.max(...zs) + 2);
}
function draw() {
  frame = 0;
  keepInside();
  const t = performance.now();
  // 絵の端まで、あと何 px あるか
  const restX = lv ? (cssW * view.s / lv.s - W) / 2 - Math.abs(view.x - lv.x) * view.s : 0, restY = lv ? (cssH * view.s / lv.s - H) / 2 - Math.abs(view.z - lv.z) * view.s : 0, rest = Math.min(restX, restY);
  if (layerDirty || !lv) drawLayer();
  else if (view.s !== lv.s) {
    // 拡大・縮小の間も、機械の速さに合わせて時々描き直す（手が止まるまでぼけたまま、にしない）
    const wait = clamp(cost * 2.5, 60, 250) - (t - lastFull);
    if (rest < -1 || wait <= 0) drawLayer();
    else { clearTimeout(timer); timer = setTimeout(dirty, wait); }
  }
  else if (rest < near()) slideLayer(restX, restY);
  const k = view.s / lv.s;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.drawImage(lg.canvas, W / 2 + (lv.x - view.x) * view.s - cssW * k / 2, H / 2 - (lv.z - view.z) * view.s - cssH * k / 2, cssW * k, cssH * k);
  drawTrains();
  for (const id of st.sel) outline(world.items.get(id), '#ffd24a');
  const at = st.hold && aim();
  if (at) drawHeld(at);
  stats.frameMs = performance.now() - t;
}
// ───────── 列車の印 ─────────

// 列車そのものは出さず、いる場所だけ
const GLIDE = 240, trainMarks = new Map();   // 列車 id → { s, from, to, at }。0.2 秒ごとに届くので、その間をなめらかに動かす
const carsNow = (m, t) => {
  const k = clamp((t - m.at) / GLIDE, 0, 1);
  return m.to.map((c, i) => { const a = m.from[i]; return { x: a.x + (c.x - a.x) * k, z: a.z + (c.z - a.z) * k, yaw: a.yaw + norm(c.yaw - a.yaw) * k, len: c.len }; });
};
function setTrains(list) {
  const t = performance.now(), had = new Map(trainMarks);
  trainMarks.clear();
  for (const m of list) {
    const to = [], old = had.get(m.id);
    for (let i = 0; i + 3 < m.c.length; i += 4) to.push({ x: m.c[i] / 1000, z: m.c[i + 1] / 1000, yaw: m.c[i + 2], len: m.c[i + 3] / 1000 });
    const now = old && old.to.length === to.length ? carsNow(old, t) : to;
    trainMarks.set(m.id, { s: m.s, to, at: t, from: to.map((c, i) => Math.hypot(now[i].x - c.x, now[i].z - c.z) < 0.6 ? now[i] : c) });   // 遠くへ置き直したときは飛ぶ
  }
  dirty();
}
function drawTrains() {
  const t = performance.now(), wide = Math.max(0.034 * view.s, 5);
  let moving = false;
  for (const m of trainMarks.values()) {
    if (t - m.at < GLIDE) moving = true;
    const [fill, edge] = m.s === 2 ? ['#8b8f96', '#2a2d33'] : m.s === 1 ? ['#ff3d9a', '#ffffff'] : ['#ffffff', '#ff3d9a'];
    const cars = carsNow(m, t);
    for (let i = cars.length - 1; i >= 0; i--) {
      const c = cars[i], [x, y] = project(c), h = Math.max(c.len * view.s * .94, wide), w = wide;
      if (x < -h || y < -h || x > W + h || y > H + h) continue;
      ctx.save(); ctx.translate(x, y); ctx.rotate(c.yaw * Math.PI / 180);
      ctx.beginPath();
      if (i === 0 && m.s !== 2) { ctx.moveTo(0, -h / 2 - w * .35); ctx.lineTo(w / 2, -h / 2 + w * .4); ctx.lineTo(w / 2, h / 2); ctx.lineTo(-w / 2, h / 2); ctx.lineTo(-w / 2, -h / 2 + w * .4); }   // 先頭車は進む向きにとがらせる
      else ctx.rect(-w / 2, -h / 2, w, h);
      ctx.closePath();
      ctx.fillStyle = fill; ctx.strokeStyle = edge; ctx.lineWidth = clamp(w * .14, 1, 3); ctx.fill(); ctx.stroke();
      ctx.restore();
    }
  }
  if (moving) dirty();
}
function drawHeld(at) {
  const { d } = st.hold, g = pose(at);
  if (d.kind !== 'prop') for (const f of free()) {   // 空いているつなぎ目の印
    const [x, y] = project(f.pos);
    if (x < 0 || y < 0 || x > W || y > H) continue;
    ctx.fillStyle = f.socket ? '#4fd0f0' : '#ffd24a'; ctx.strokeStyle = '#000a'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.arc(x, y, clamp(view.s * 0.006, 2.5, 7), 0, 7); ctx.fill(); ctx.stroke();
  }
  const look = st.hold.from ? { ...st.hold.from, ...g.pose, color: st.hold.from.color, text: st.hold.from.text, ink: st.hold.from.ink, bg: st.hold.from.bg, size: st.hold.from.size } : g.pose;
  drawPart(ctx, view, W / 2, H / 2, dpr, look, d, g.snapped ? 0.92 : 0.65);
  outline(look, g.snapped ? '#4be36a' : '#ffffff');
  const b = baseOf(g.pose, d);
  if (b > 0.005) { const [x, y] = project(toWorld(g.pose, local(d, centre(d), g.pose.flip))); tag(x, y + 30, `高さ ${Math.round(b * 1000)} mm`); }
}
function tag(x, y, s) {
  ctx.font = '600 13px system-ui,sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const w = ctx.measureText(s).width + 12;
  ctx.fillStyle = '#000b'; ctx.fillRect(x - w / 2, y - 10, w, 20); ctx.fillStyle = '#fff'; ctx.fillText(s, x, y);
}
function outline(p, col) {
  if (!p) return;
  const b = box(parts.get(p.part), p.flip), k = partScale(p);
  ctx.beginPath();
  for (const [x, z] of [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]]) ctx.lineTo(...project(toWorld(p, { x: x * k, y: 0, z: z * k })));
  ctx.closePath();
  ctx.strokeStyle = '#000a'; ctx.lineWidth = 5; ctx.stroke(); ctx.strokeStyle = col; ctx.lineWidth = 2.5; ctx.stroke();
}

// ───────── 持つ・置く・選ぶ ─────────

let freeList = null, freeKey = '';
const moving = () => st.hold?.moving ? new Set([st.hold.moving]) : null;
function free() {
  const k = world.version + '/' + (st.hold?.moving || 0);
  if (k !== freeKey) { freeKey = k; freeList = freePorts(world, parts, moving()); }
  return freeList;
}
function pose(at) {
  const t = performance.now(), h = st.hold, f = onFloor(h.d, h.flip, at, h.yaw);
  f.y += groundAt(world, parts, at, moving());
  const r = snap(world, parts, h.d, f, moving(), free());
  stats.snapMs = performance.now() - t;
  return r;
}
function hold(d, o = {}) {
  const was = st.hold?.moving;
  st.sel.clear();
  st.hold = { d, flip: !!o.flip, yaw: o.yaw ?? st.hold?.yaw ?? 0, moving: o.moving || 0, from: o.from || null };
  ui(); dirty(!!(o.moving || was));
}
function drop() { const m = st.hold?.moving; st.hold = null; ui(); dirty(!!m); }
function put() {
  const at = aim(), h = st.hold;
  if (!at || !h) return;
  const r = pose(at), p = { ...r.pose };
  if (h.from) {
    for (const k of ['color', 'text', 'ink', 'bg', 'size']) p[k] = h.from[k];
    if (h.d.id === h.from.part) p.lever = h.from.lever;
    if (h.moving) p.owner = h.from.owner;
  }
  const op = h.moving ? world.moveOp(h.moving, p) : world.addOp(p);
  world.do([op]);
  if (h.moving) { st.hold = null; select(op.id); }
  else if (hasText(h.d.id) && !h.from) { st.hold = null; select(op.id); askText(); }   // 書くところまで続けて
  ui(); dirty(true);
}
const alphaOf = new Map();
/** 部品の絵の、透けていない所に当たったか（tol = 指の太さ m）。 */
function hit(p, d, at, tol) {
  const l = rot(-p.yaw, { x: at.x - p.x, y: 0, z: at.z - p.z }), b = box(d, p.flip), k = partScale(p);
  if (p.part === 'flag_nobori') {
    tol = Math.max(tol, 0.02);
    const n = labels.get(p.id), y = p.z - at.z;
    if (n && Math.abs(at.x - p.x) <= n.w / 2 && y >= n.y && y <= n.y + n.h) return true;
  }
  if (l.x < b[0] * k - tol || l.x > b[2] * k + tol || l.z < b[1] * k - tol || l.z > b[3] * k + tol) return false;
  if (!d.img) return true;
  const key = fileOf(d, p.flip);
  let h = alphaOf.get(key);
  if (!h) {
    const m = load(key);
    if (!m) return true;
    const c = m[Math.min(1, m.length - 1)];
    alphaOf.set(key, h = { w: c.width, h: c.height, a: c.getContext('2d').getImageData(0, 0, c.width, c.height).data });
  }
  const px = h.w / (b[2] - b[0]), x = (l.x - b[0]) * px, y = (b[3] - l.z) * h.h / (b[3] - b[1]), r = Math.ceil(tol * px);
  for (const [i, j] of [[0, 0], [r, 0], [-r, 0], [0, r], [0, -r]]) {
    const u = Math.floor(x + i), v = Math.floor(y + j);
    if (u >= 0 && v >= 0 && u < h.w && v < h.h && h.a[(v * h.w + u) * 4 + 3] > 60) return true;
  }
  return false;
}
function pick(at) {
  if (!at) return 0;
  const l = order(), tol = (st.touch ? 8 : 3) / view.s;
  for (let i = l.length - 1; i >= 0; i--) {
    const { p, d } = l[i];
    if ((st.deskLock && isDesk(d)) || !onLevel(p, d)) continue;
    if (hit(p, d, at, tol)) return p.id;
  }
  return 0;
}
function select(id) { st.sel.clear(); if (id) st.sel.add(id); ui(); dirty(); }
const one = () => world.items.get([...st.sel][0]);
function grab(id) {
  const p = world.items.get(id);
  if (!p) return false;
  const d = parts.get(p.part);
  if (!st.touch && !st.mouse) st.mouse = { x: W / 2, y: H / 2 };
  hold(d, { flip: p.flip, yaw: p.yaw, moving: id, from: { ...p } });
  say(`「${d.name}」をつかみました`);
  return true;
}

/** 左右違い・A/B 違いの相手。 */
function mirror(d) {
  for (const [a, b] of [['_l', '_r'], ['_r', '_l'], ['_a', '_b'], ['_b', '_a']]) if (d.id.endsWith(a)) return parts.get(d.id.slice(0, -2) + b);
  return null;
}
function change(f) { const p = one(); if (!p) return; const q = f({ ...p }, parts.get(p.part)); if (q) world.do([world.moveOp(p.id, q)]); ui(); dirty(true); }
function turn(deg) {
  if (st.hold) { st.hold.yaw = norm(st.hold.yaw + deg); dirty(); return; }
  change((p, d) => { const m = local(d, centre(d), p.flip), c = toWorld(p, m), yaw = norm(p.yaw + deg), r = rot(yaw, m); return { ...p, yaw, x: c.x - r.x, z: c.z - r.z }; });
}
function flip() {
  const h = st.hold;
  if (h) {
    const m = mirror(h.d);
    if (h.d.flippable) h.flip = !h.flip; else if (m) h.d = m; else return say('この部品は裏返し・左右違いがありません');
    ui(); dirty();
    return;
  }
  change((p, d) => {
    const c = toWorld(p, local(d, centre(d), p.flip)), to = d.flippable ? d : mirror(d);
    if (!to) return void say(`「${d.name}」は裏返せません`);
    const q = onFloor(to, d.flippable && !p.flip, c, d.flippable ? 180 - p.yaw : p.yaw);
    return { ...p, part: to.id, flip: q.flip, yaw: q.yaw, x: q.x, z: q.z, y: q.y + baseOf(p, d), lever: '' };
  });
}
function del() { if (st.sel.size) { world.do([...st.sel].map(id => world.removeOp(id))); st.sel.clear(); ui(); dirty(true); } }
const ACTS = {
  grab: () => { const p = one(); if (p) grab(p.id); }, rotL: () => turn(-45), rotR: () => turn(45), flip,
  up: () => change(p => ({ ...p, y: p.y + STEP })), down: () => change(p => ({ ...p, y: p.y - STEP })),
  color: () => $('dColor').showModal(), text: () => askText(), del, none: () => select(0),
  copy: () => { const p = one(); if (p) hold(parts.get(p.part), { flip: p.flip, yaw: p.yaw, from: { ...p } }); },
};
// 文字の窓: 選ぶとすぐ床で見え、「書く」で決まる。旗は 布 = color・文字 = ink、横書きは 文字 = color・背景 = bg（PC 版の FlagLook と同じ）
const INKS = [['', ''], ['黒', '#2A2A2E'], ['白', '#F2F2F0'], ['赤', '#D8282A'], ['青', '#1E3FD8'], ['水色', '#4FB4F0'], ['緑', '#3C9A3C'], ['黄', '#F2C81E'], ['オレンジ', '#F08A1E'], ['ピンク', '#F07AB4'], ['紫', '#8A4AC8'], ['茶', '#8A5A32']];
const SIZES = [[1, '小'], [0, '中'], [2, '大'], [3, '特大']];
function askText() {
  const p = one();
  if (!p || !hasText(p.part)) return;
  endText();
  st.preview = { ...p };
  if (p.part === 'text_plain' && !p.text && !p.bg) st.preview.bg = '#F2F2F0';   // 床の文字をこれから書くときは背景を白に（PC 版と同じ）
  $('tText').value = p.text;
  paintText();
  $('dText').showModal();
  $('tText').focus();
  // 窓に隠れる文字は、窓の下に見える所まで床をずらす。とじたら戻す
  const box = $('dText').getBoundingClientRect(), x = innerWidth / 2 + (p.x - view.x) * view.s, y = innerHeight / 2 - (p.z - view.z) * view.s;
  if (x > box.left - 80 && x < box.right + 80 && y < box.bottom + 70) {
    askFrom = { x: view.x, z: view.z };
    view.z = p.z + (Math.min(box.bottom + 90, innerHeight - 130) - innerHeight / 2) / view.s;
    dirty(true);
  }
}
let askFrom = null;
function paintText() {
  const q = st.preview, flag = q.part === 'flag_nobori', inkKey = flag ? 'ink' : 'color', bgKey = flag ? 'color' : 'bg';
  const set = (k, v) => { q[k] = v; paintText(); };
  const row = (id, key, first) => $(id).replaceChildren(...INKS.map(([n, c]) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = c ? '' : first; b.ariaLabel = n || first; b.ariaPressed = String((q[key] || '').toUpperCase() === c.toUpperCase());
    if (c) b.style.background = c;
    b.onclick = () => set(key, c);
    return b;
  }));
  row('tInk', inkKey, flag ? '自動' : '元');
  row('tBg', bgKey, flag ? '元' : 'なし');
  $('tSize').replaceChildren(...SIZES.map(([v, n]) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = n; b.ariaPressed = String(q.size === v); b.onclick = () => set('size', v);
    return b;
  }));
  dirty(true);
}
const textNow = () => $('tText').value.replace(/\r/g, '').trim().slice(0, 60);
$('tText').oninput = () => { st.preview.text = textNow(); dirty(true); };
function endText() { st.preview = null; if (askFrom) { Object.assign(view, askFrom); askFrom = null; } dirty(true); }
$('dText').onclose = () => { if (!$('dText').open) endText(); };   // 合図は遅れて届くことがある。もう開き直していたら何もしない

// ───────── 指・マウス・キー ─────────

const ptr = new Map();
let gest = null, longT = 0;
const pair = () => { const [a, b] = [...ptr.values()]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) || 1 }; };
function zoom(k, x, y) { const a = unproject(x, y); view.s = clamp(view.s * k, 6, 3000); const b = unproject(x, y); view.x += a.x - b.x; view.z += a.z - b.z; dirty(); }
cv.addEventListener('pointerdown', e => {
  setTouch(e.pointerType !== 'mouse');
  closePalette();
  try { cv.setPointerCapture(e.pointerId); } catch { /* もう離れている */ }
  ptr.set(e.pointerId, { x: e.clientX, y: e.clientY });
  clearTimeout(longT);
  if (ptr.size >= 2) { gest = { two: ptr.size === 2 ? pair() : null, multi: true }; return; }
  st.mouse = { x: e.clientX, y: e.clientY };
  gest = { x: e.clientX, y: e.clientY, btn: e.button, moved: false };
  // 長押し = つかむ（タッチは真ん中の十字の下、マウスは指した所）
  longT = setTimeout(() => { if (gest && !gest.moved && !gest.multi && !st.hold && gest.btn === 0 && grab(pick(aim()))) gest.done = true; }, 350);
});
cv.addEventListener('pointermove', e => {
  if (e.pointerType === 'mouse') { setTouch(false); st.mouse = { x: e.clientX, y: e.clientY }; if (st.hold) dirty(); }
  const p = ptr.get(e.pointerId);
  if (!p || !gest) return;
  if (gest.multi) {
    p.x = e.clientX; p.y = e.clientY;
    if (!gest.two || ptr.size !== 2) return;
    const n = pair(), o = gest.two;
    view.x -= (n.x - o.x) / view.s; view.z += (n.y - o.y) / view.s;
    zoom(n.d / o.d, n.x, n.y);
    gest.two = n;
    return;
  }
  if (!gest.moved && Math.hypot(e.clientX - gest.x, e.clientY - gest.y) < (st.touch ? 10 : 4)) return;
  gest.moved = true;
  clearTimeout(longT);
  view.x -= (e.clientX - p.x) / view.s; view.z += (e.clientY - p.y) / view.s;
  p.x = e.clientX; p.y = e.clientY;
  dirty();
});
function up(e) {
  if (!ptr.delete(e.pointerId)) return;
  clearTimeout(longT);
  const g = gest;
  if (g?.multi) { g.two = null; if (!ptr.size) gest = null; return; }   // 2 本指のあとは、全部離れるまで何もしない
  gest = null;
  if (!g || g.moved || g.done || e.type === 'pointercancel') return;
  if (g.btn === 2) { if (st.hold) drop(); else select(0); }
  else if (g.btn === 0) { if (st.hold) put(); else select(pick(aim())); }
}
cv.addEventListener('pointerup', up);
cv.addEventListener('pointercancel', up);
cv.addEventListener('contextmenu', e => e.preventDefault());
cv.addEventListener('wheel', e => { e.preventDefault(); zoom(Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0015)), e.clientX, e.clientY); }, { passive: false });
for (const n of ['gesturestart', 'gesturechange']) document.addEventListener(n, e => e.preventDefault());   // Safari のページ全体の拡大を止める
addEventListener('keydown', e => {
  if (document.querySelector('dialog[open]') || e.target.matches('input,textarea')) return;
  const k = e.key.toLowerCase(), c = e.ctrlKey || e.metaKey;
  const f = c ? { z: e.shiftKey ? redo : undo, y: redo }[k]
    : { e: ACTS.rotL, r: ACTS.rotR, f: flip, escape: () => st.hold ? drop() : select(0), delete: del, backspace: del, pageup: ACTS.up, pagedown: ACTS.down }[k];
  if (f) { e.preventDefault(); f(); }
});
function setTouch(on) { if (on === st.touch && document.body.classList.contains('touch') === on) return; st.touch = on; document.body.classList.toggle('touch', on); dirty(); }

// ───────── ボタン・パレット ─────────

let sayT = 0;
function say(s) { $('say').textContent = s; $('say').classList.add('on'); clearTimeout(sayT); sayT = setTimeout(() => $('say').classList.remove('on'), 2500); }
function ui() {
  for (const id of st.sel) if (!world.items.has(id)) st.sel.delete(id);
  document.body.classList.toggle('hold', !!st.hold);
  document.body.classList.toggle('sel', st.sel.size > 0 && !st.hold);
  $('count').textContent = `${world.items.size} 個`;
  $('bUndo').disabled = !world.undoList.length; $('bRedo').disabled = !world.redoList.length;
  const p = one(), d = p && parts.get(p.part);
  document.querySelector('[data-a=text]').hidden = !p || !hasText(p.part);
  document.querySelector('[data-a=color]').hidden = !d || !d.paint || hasText(d.id);
  for (const b of $('grid').children) b.classList.toggle('on', !!st.hold && !st.hold.moving && b.dataset.id === st.hold.d.id);
}
function undo() { st.hold = null; world.undo(); ui(); dirty(true); }
function redo() { st.hold = null; world.redo(); ui(); dirty(true); }
$('bUndo').onclick = undo; $('bRedo').onclick = redo; $('bFit').onclick = fit;
$('bRotL').onclick = ACTS.rotL; $('bRotR').onclick = ACTS.rotR; $('bFlip').onclick = flip; $('bCancel').onclick = drop;
for (const b of document.querySelectorAll('#selbar button')) b.onclick = () => ACTS[b.dataset.a]();
function setLevel(n) { st.level = n; $('bLevel').textContent = '高さ: ' + (n === 0 ? '全部' : n === 1 ? '床' : `${n - 1}段上`); select(0); dirty(true); }
$('bLevel').onclick = () => {
  const have = [...new Set(order().filter(o => !isDesk(o.d)).flatMap(o => levels(o.p, o.d)))].sort((a, b) => a - b);
  setLevel(have.find(l => l > st.level) || 0);
};
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();
$('bMenu').onclick = () => $('dMenu').showModal();
$('mDesk').onchange = e => { st.deskLock = e.target.checked; };
// ファイルを開く・書き出す・新しい床は、わざと置かない。opened は確認用
function opened(text, name) {
  const n = world.fromJson(text, parts);
  st.hold = null; st.sel.clear(); setLevel(0); ui(); fit();
  say(`「${name}」を開きました（${world.items.size} 個${n ? `、読めない部品 ${n} 個は飛ばしました` : ''}）`);
}
$('tOk').onclick = () => { const { text, color, ink, bg, size } = st.preview; change(p => ({ ...p, text, color, ink, bg, size })); $('dText').close(); endText(); };

const PAINTS = [['元の色', ''], ['青', '#1E3FD8'], ['水色', '#4FB4F0'], ['灰', '#9A9EA4'], ['茶', '#8A5A32'], ['木', '#C9A26B'], ['緑', '#3C9A3C'], ['黄', '#F2C81E'],
  ['オレンジ', '#F08A1E'], ['赤', '#D8282A'], ['ピンク', '#F07AB4'], ['紫', '#8A4AC8'], ['白', '#F2F2F0'], ['黒', '#2A2A2E'], ['こげ茶', '#4A3020'], ['黄緑', '#9ACD32']];
for (const [n, c] of PAINTS) {
  const b = document.createElement('button');
  b.textContent = n;
  if (c) { b.style.background = c; b.style.color = ['青', '茶', '緑', '赤', '紫', '黒', 'こげ茶'].includes(n) ? '#fff' : '#111'; }
  b.onclick = () => { change(p => ({ ...p, color: c })); $('dColor').close(); };
  $('colors').append(b);
}

const TABS = ['基本レール', 'ポイント', '橋脚', '駅・トンネル', '鉄橋', 'その他', '机', '建築資材', 'トミカタウン', 'モータートミカ'];
const SAME = { 'レール': '基本レール', 'プラレール資材': 'その他', 'プラレールその他': 'その他', '駅・トンネル・踏切': '駅・トンネル', 'ポイントレール': 'ポイント' };
const catName = c => { c = c.replace(/^\d+_?/, ''); return SAME[c] || c; };
const groups = new Map();
for (const d of parts.all) if (!d.hidden) { const c = catName(d.cat); if (!groups.has(c)) groups.set(c, []); groups.get(c).push(d); }
for (const l of groups.values()) l.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
groups.set('机', [[1800, 450, 700], [1800, 600, 700], [1800, 900, 700], [1500, 600, 700], [1200, 450, 700], [1200, 600, 700], [900, 450, 700], [900, 900, 700]].map(a => parts.get('desk_' + a.join('x'))));
const rank = t => { const i = TABS.indexOf(t); return i < 0 ? 99 : i; };
const tabs = [...groups.keys()].sort((a, b) => rank(a) - rank(b));
function openPalette() { $('palette').classList.add('open'); document.body.classList.add('pal'); $('bPal').textContent = '部品 ▼'; }
function closePalette() { $('palette').classList.remove('open'); document.body.classList.remove('pal'); $('bPal').textContent = '部品 ▲'; }
$('bPal').onclick = () => $('palette').classList.contains('open') ? closePalette() : openPalette();
function cell(d) {
  const b = document.createElement('button');
  b.dataset.id = d.id;
  if (d.thumb) { const i = new Image(); i.loading = 'lazy'; i.alt = ''; i.src = png(`thumbs/${d.id}.png`); b.append(i); }
  else {
    const s = document.createElement('span');
    s.className = 'desk';
    if (d.desk) { const i = document.createElement('i'); i.style.width = d.max.x * 36 + 'px'; i.style.height = d.max.z * 36 + 'px'; s.append(i); }
    else s.textContent = d.id === 'flag_nobori' ? '旗' : 'あいう';
    b.append(s);
  }
  b.append(d.name);
  b.onclick = () => { if (st.hold?.moving) drop(); hold(d); closePalette(); if (st.touch) say('床を動かして、タップで置く'); };
  return b;
}
function showTab(t) {
  for (const b of $('tabs').children) b.classList.toggle('on', b.textContent === t);
  $('grid').replaceChildren(...groups.get(t).map(cell));
  $('grid').scrollTop = 0;
  ui();
}
for (const t of tabs) { const b = document.createElement('button'); b.textContent = t; b.onclick = () => { showTab(t); openPalette(); }; $('tabs').append(b); }

// ───────── 起動・保存 ─────────

function fit() {
  let r = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { p, d } of order()) {
    const b = box(d, p.flip);
    for (const x of [b[0], b[2]]) for (const z of [b[1], b[3]]) { const q = toWorld(p, { x, y: 0, z }); r = [Math.min(r[0], q.x), Math.min(r[1], q.z), Math.max(r[2], q.x), Math.max(r[3], q.z)]; }
  }
  if (!Number.isFinite(r[0])) r = [-0.8, -0.8, 0.8, 0.8];
  view.x = (r[0] + r[2]) / 2; view.z = (r[1] + r[3]) / 2;
  view.s = clamp(Math.min((W - 40) / (r[2] - r[0]), (H - 190) / (r[3] - r[1])), 6, 900);
  dirty(true);
}
function resize() { W = innerWidth; H = innerHeight; dpr = Math.min(devicePixelRatio || 1, 2); cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); dirty(true); }
// 遊べるのは、サーバーが公開している床だけ。床はブラウザに残さない。
// 例外: 見た目を試すための版（window.TRIAL。tools/pack.py trial）だけは、サーバーにつながず自分のブラウザの中で動く
function trial() {
  let saveT = 0;
  const save = () => { clearTimeout(saveT); saveT = 0; try { localStorage.setItem(SAVE, world.toJson()); } catch { say('ブラウザに保存できませんでした'); } };
  world.onChange = () => { if (!saveT) saveT = setTimeout(save, 500); };
  addEventListener('pagehide', () => { if (saveT) save(); });
  try { const t = localStorage.getItem(SAVE); if (t) world.fromJson(t, parts); } catch (e) { console.warn(e); say('前の床を読めませんでした'); }
  $('join').hidden = true; $('mLeave').hidden = true;
}
const WHY = { code: 'コードがちがいます', closed: 'サーバーがまだ床をひらいていません', full: 'いっぱいです（Web からは 8 人まで）', server: 'サーバーにつながりませんでした' };
/** 打った（貼った）サーバーの住所から、つなぐ先だけを取り出す。読めなければ ''。 */
function hostOf(s) {
  try { const u = new URL(/^https?:\/\//i.test(s = s.trim()) ? s : 'https://' + s); return /^[a-z0-9.-]+(:\d+)?$/i.test(u.host) && (u.host.includes('.') || u.hostname === 'localhost') ? u.host : ''; } catch { return ''; }
}
function online() {
  $('mNote').textContent = '床はサーバーに保存されます。ピンクの印は走っている列車、白は電源が切れている列車、灰色は脱線した列車です。列車がいる線路を消したり動かしたりすると、脱線します。';
  // 画面をサーバーとは別の所（GitHub）に置いた版: サーバーの住所も入れる。…/#xxxx.trycloudflare.com のように後ろに付けて渡せる
  const away = !!window.AWAY;
  $('jAt').hidden = !away;
  if (away) { const take = () => { const h = hostOf(location.hash.slice(1)); if (h) $('jHost').value = h; }; take(); addEventListener('hashchange', take); }
  const link = net(world, parts, {
    trains: setTrains,
    show(state, why) {
      const off = state !== 'on';
      $('join').hidden = !off;
      $('jForm').hidden = state === 'lost';
      $('jGo').disabled = state === 'wait';
      $('jWhy').textContent = state === 'lost' ? '切れました。つなぎ直しています…' : state === 'wait' ? 'つないでいます…' : WHY[why] || '';
      if (off) { for (const d of document.querySelectorAll('dialog[open]')) d.close(); st.hold = null; st.sel.clear(); ui(); }
      if (state === 'join') try { sessionStorage.removeItem('code'); } catch { /* 使えなくてもよい */ }
      if (state === 'on') try { sessionStorage.setItem('code', $('jCode').value); sessionStorage.setItem('host', $('jHost').value); } catch { /* 同上 */ }
    },
    changed(all) {
      if (st.hold?.moving && !world.items.has(st.hold.moving)) { st.hold = null; say('ほかの人が消しました'); }
      if (st.preview && !world.items.has(st.preview.id)) $('dText').close();
      ui();
      if (all) fit(); else dirty(true);
    },
  });
  $('jForm').onsubmit = e => { e.preventDefault(); const c = $('jCode').value.trim(), at = hostOf($('jHost').value); if (away && !at) { $('jWhy').textContent = 'サーバーのアドレスを入れてください'; return; } if (c) { $('jCode').blur(); link.join(c, away && at); } };
  $('mLeave').onclick = () => link.leave();
  let was = '';
  try { was = sessionStorage.getItem('code') || ''; } catch { /* 同上 */ }
  if (was && away) try { $('jHost').value = sessionStorage.getItem('host') || $('jHost').value; } catch { /* 同上 */ }
  if (was) { $('jCode').value = was; link.join(was, away && hostOf($('jHost').value)); }   // 読み込み直したとき
}
addEventListener('resize', resize);
resize();
setTouch(st.touch);
showTab(tabs[0]);
if (window.TRIAL) trial(); else online();
fit();
ui();
window.placraft = { world, parts, view, st, stats, dirty, draw, drawLayer, fit, pose, opened, free, trainMarks, setTrains };   // 確認用
