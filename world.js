// 床と部品表とつなぎ判定。PC 版の World/PartsDb.cs・WorldModel.cs・Snapper.cs を写したもの（画面には触らない。node でも動く）。
// 決まりを変えたら Web/tools/parity の確認も通すこと。位置は m、向きは +Z から時計回りの度、上から見て右が +x・上が +z。

export const IslandRailOffsets = [0.05375, 0.06];

const RAD = Math.PI / 180, F = Math.fround;   // PC 版は単精度。同じ近さの候補が並ぶときも同じ方を選ぶよう、計算の途中も単精度にそろえる
const JoinTol = F(0.004), SocketTol = F(0.006), EdgeTol = F(0.03), MM3 = F(0.003), MM2 = F(0.002), MM1 = F(0.001);
export const settings = { radius: F(0.05) };
export function norm(a) { a = F(a) % 360; if (a > 180) a -= 360; if (a <= -180) a += 360; return F(a); }
const angDiff = (a, b) => Math.abs(norm(a - b));
export function rot(yaw, v) { const c = Math.cos(yaw * RAD), s = Math.sin(yaw * RAD); return { x: F(v.x * c + v.z * s), y: F(v.y), z: F(-v.x * s + v.z * c) }; }
const add = (a, b) => ({ x: F(a.x + b.x), y: F(a.y + b.y), z: F(a.z + b.z) });
const sub = (a, b) => ({ x: F(a.x - b.x), y: F(a.y - b.y), z: F(a.z - b.z) });
const dxz = (a, b) => { const x = F(a.x - b.x), z = F(a.z - b.z); return F(Math.sqrt(F(F(x * x) + F(z * z)))); };
const d3 = (a, b) => F(Math.hypot(F(a.x - b.x), F(a.y - b.y), F(a.z - b.z)));
export const toWorld = (pl, v) => { return add(pl, rot(pl.yaw, v)); };
const setPos = (pl, p) => { pl.x = F(p.x); pl.y = F(p.y); pl.z = F(p.z); return pl; };

// ───────── 部品表 ─────────

export class Parts {
  constructor(json) {
    this.all = []; this.byId = new Map();
    const v = a => ({ x: F(a[0]), y: F(a[1]), z: F(a[2]) }), port = a => ({ pos: v(a), yaw: F(a[3]) });
    for (const p of json.parts) {
      const d = {
        id: p.id, name: p.name, cat: p.cat, kind: p.kind, min: v(p.min), max: v(p.max),
        ports: (p.ports || []).map(port), sockets: (p.sockets || []).map(port), roads: (p.roads || []).map(port), links: (p.links || []).map(port),
        seatBody: !!p.seatBody, flippable: !!p.flip, flipPorts: [], flipUnused: new Set(),
        hidden: !!p.hidden, img: p.img, imgF: p.imgF, paint: !!p.paint, main: p.main, thumb: !!p.thumb,
      };
      if (p.flip) { d.axisX = F(p.flip.axisX); d.height = F(p.flip.height); d.flipPorts = (p.flip.ports || []).map(port); d.flipUnused = new Set(p.flip.unused || []); }
      this.all.push(d); this.byId.set(d.id, d);
    }
  }
  get(id) {
    if (!id) return null;
    const have = this.byId.get(id);
    if (have) return have;
    const m = /^desk_(\d+)x(\d+)x(\d+)$/.exec(id);
    if (!m) return null;
    const [w, dp, h] = m.slice(1).map(Number);
    if (w < 50 || w > 10000 || dp < 50 || dp > 10000 || h < 1 || h > 2000) return null;
    const d = { id, name: `机 ${w}×${dp}×${h}`, cat: '机', kind: 'prop', desk: true, min: { x: 0, y: 0, z: 0 }, max: { x: w / 1000, y: h / 1000, z: dp / 1000 },
      ports: [], sockets: [], roads: [], links: [], flippable: false, flipPorts: [], flipUnused: new Set(), paint: true, main: '#dbc294' };
    this.byId.set(id, d);
    return d;
  }
}
export const isDesk = d => !!d && (d.cat === '机' || d.name.includes('机') || d.name.includes('座卓'));
export const hasText = id => id === 'flag_nobori' || id === 'text_plain';
export const portsFor = (d, f) => f && d.flippable ? d.flipPorts : d.ports;
const portUsable = (d, f, i) => !(f && d.flippable && d.flipUnused.has(i));
export const local = (d, p, f) => f && d.flippable ? { x: 2 * d.axisX - p.x, y: d.height - p.y, z: p.z } : p;
export const centre = d => ({ x: F((d.min.x + d.max.x) / 2), y: 0, z: F((d.min.z + d.max.z) / 2) });
export const localBottom = (d, f) => f && d.flippable ? F(d.height - d.max.y) : d.min.y;
export const localTop = (d, f) => f && d.flippable ? d.height - d.min.y : d.max.y;
const seatOffset = (d, p) => d.seatBody ? p.pos.y : 0;

// ───────── 床（変更は「部品 id をこの状態に」の並び。元に戻す・やり直しつき） ─────────

export const defaultVenue = (w = 30, d = 30) => [-w / 2, -d / 2, w / 2, -d / 2, w / 2, d / 2, -w / 2, d / 2];
const FIELDS = { id: 0, part: '', x: 0, y: 0, z: 0, yaw: 0, flip: false, owner: 0, color: '', lever: '', text: '', ink: '', bg: '', size: 0 };
/** 位置は PC 版と同じ単精度にそろえる（保存して開き直しても動かない）。 */
export function placement(o) {
  const p = {};
  for (const k in FIELDS) p[k] = o[k] ?? FIELDS[k];
  for (const k of ['x', 'y', 'z', 'yaw']) p[k] = Math.fround(p[k]);
  return p;
}
const same = (a, b) => Object.keys(FIELDS).every(k => a[k] === b[k]);

export class World {
  constructor() { this.items = new Map(); this.venue = defaultVenue(); this.version = 0; this.undoList = []; this.redoList = []; this.next = 1; this.trains = []; this.onChange = null; this.onOps = null; this.block = 0; }
  /** id は人ごとに別のかたまり（100 万ずつ）から取る（PC 版の WorldModel.IdBlock と同じ）。 */
  _bump(id) { if (id > this.block * 1e6 && id <= (this.block + 1) * 1e6) this.next = Math.max(this.next, id + 1); }
  newId() { return this.next++; }
  /** ops: [{id, before, after}]（null は無い状態）。実際に変わったものだけ当てて、元に戻せるように積む。 */
  do(ops) {
    ops = ops.filter(o => (o.before || o.after) && !(o.before && o.after && same(o.before, o.after)));
    if (!ops.length) return false;
    this._apply(ops, 'after');
    this.undoList.push(ops); if (this.undoList.length > 200) this.undoList.shift();
    this.redoList = [];
    return true;
  }
  _apply(ops, side) {
    const done = [];
    for (const o of ops) {
      const p = o[side], from = o[side === 'after' ? 'before' : 'after'];
      if (!!from !== this.items.has(o.id)) continue;   // ほかの人が先に消した・置いた
      if (p) { this.items.set(o.id, p); this._bump(o.id); } else this.items.delete(o.id);
      done.push(o.id);
    }
    this.version++; this.onChange?.(); if (done.length) this.onOps?.(done);
  }
  /** 届いた姿をそのまま当てる（元に戻すには積まない）。list: [[id, 部品 か null]]。変わったら true。 */
  force(list) {
    let n = 0;
    for (const [id, p] of list) {
      const cur = this.items.get(id);
      if (!p ? !cur : cur && same(cur, p)) continue;
      if (p) { this.items.set(id, p); this._bump(id); } else this.items.delete(id);
      n++;
    }
    if (n) { this.version++; this.onChange?.(); }
    return n > 0;
  }
  undo() { const o = this.undoList.pop(); if (!o) return false; this._apply([...o].reverse(), 'before'); this.redoList.push(o); return true; }
  redo() { const o = this.redoList.pop(); if (!o) return false; this._apply(o, 'after'); this.undoList.push(o); return true; }
  addOp(p) { const a = placement({ ...p, id: this.newId() }); return { id: a.id, before: null, after: a }; }
  moveOp(id, to) { return { id, before: this.items.get(id), after: placement({ ...to, id }) }; }
  removeOp(id) { return { id, before: this.items.get(id), after: null }; }
  replace(items, venue, trains) {
    this.items = new Map(items.map(p => [p.id, placement(p)]));
    this.venue = Array.isArray(venue) && venue.length >= 6 && venue.length % 2 === 0 && venue.every(Number.isFinite) ? venue : defaultVenue();
    this.trains = trains || []; this.undoList = []; this.redoList = []; this.next = this.block * 1e6 + 1;
    for (const id of this.items.keys()) this._bump(id);
    this.version++; this.onChange?.();
  }
  /** PC 版・Android 版と同じ保存形式（WorldFile.cs）。 */
  toJson() { return JSON.stringify({ version: 2, app: 'PlotWorld', items: [...this.items.values()].sort((a, b) => a.id - b.id), venue: this.venue, trains: this.trains }, null, 1); }
  fromJson(text, parts) {
    const d = JSON.parse(text);
    if (!d || d.app !== 'PlotWorld' || !Array.isArray(d.items)) throw new Error('プラクラフトの床のファイルではありません');
    if (d.version > 2) throw new Error('新しい版で保存されたファイルです');
    const num = p => ['x', 'y', 'z', 'yaw'].every(k => p[k] === undefined || Number.isFinite(p[k]));
    const ok = d.items.filter(p => p && Number.isInteger(p.id) && p.id > 0 && num(p) && parts.get(p.part));
    this.replace(ok, d.venue, d.trains);
    return d.items.length - ok.length;
  }
}

// ───────── つなぎ目 ─────────

export function portsOf(pl, d) {
  const out = [];
  portsFor(d, pl.flip).forEach((p, i) => { if (portUsable(d, pl.flip, i)) out.push({ id: pl.id, i, socket: false, pos: toWorld(pl, p.pos), yaw: norm(pl.yaw + p.yaw) }); });
  d.sockets.forEach((p, i) => out.push({ id: pl.id, i, socket: true, pos: toWorld(pl, p.pos), yaw: norm(pl.yaw + p.yaw) }));
  return out;
}
function roadsOf(pl, d) {
  if (pl.flip && d.flippable) return [];
  return d.roads.map((p, i) => ({ id: pl.id, i, road: true, pos: toWorld(pl, p.pos), yaw: norm(pl.yaw + p.yaw) }));
}
const each = function* (w, db, ex) { for (const pl of w.items.values()) { if (ex && ex.has(pl.id)) continue; const d = db.get(pl.part); if (d) yield [pl, d]; } };

/** 上から見た升目に分けて、近くのものだけ調べる（数千個でも重くならないように）。 */
class Grid {
  constructor(list, cell = 0.01) { this.c = cell; this.m = new Map(); for (const a of list) { const k = this.key(a.pos.x, a.pos.z); const l = this.m.get(k); if (l) l.push(a); else this.m.set(k, [a]); } }
  key(x, z, i = 0, j = 0) { return (Math.floor(x / this.c) + i) * 4194304 + Math.floor(z / this.c) + j; }
  some(p, f) { for (let i = -1; i < 2; i++) for (let j = -1; j < 2; j++) { const l = this.m.get(this.key(p.x, p.z, i, j)); if (l && l.some(f)) return true; } return false; }
}

/** 床が変わるまで使い回す（持っている部品を動かすたびに全部調べ直さない）。 */
const memos = new WeakMap();
function memo(w, ex, name, f) {
  let m = memos.get(w);
  if (!m || m.v !== w.version) memos.set(w, m = { v: w.version, m: new Map() });
  const k = name + (ex ? [...ex].join() : '');
  if (!m.m.has(k)) m.m.set(k, f());
  return m.m.get(k);
}

const freeRoads = (w, db, ex) => [...memo(w, ex, 'roads', () => findRoads(w, db, ex))];   // 呼んだ側が足すので写しを返す
function findRoads(w, db, ex) {
  const all = [];
  for (const [pl, d] of each(w, db, ex)) if (d.roads.length) all.push(...roadsOf(pl, d));
  const g = new Grid(all);
  return all.filter(a => !g.some(a.pos, b => b.id !== a.id && d3(a.pos, b.pos) < JoinTol && angDiff(a.yaw, b.yaw + 180) < 10));
}

export const freePorts = (w, db, ex = null, forPier = false) => memo(w, ex, forPier ? 'pier' : 'free', () => findFree(w, db, ex, forPier));
function findFree(w, db, ex, forPier) {
  const all = [], ends = [];
  for (const [pl, d] of each(w, db, ex)) { all.push(...portsOf(pl, d)); if (d.roads.length && d.kind === 'prop') ends.push(...roadsOf(pl, d)); }
  const g = new Grid(all), ge = new Grid(ends);
  return all.filter(a => {
    if (!a.socket && ge.some(a.pos, r => d3(r.pos, a.pos) < JoinTol)) return false;
    return !g.some(a.pos, b => {
      if (b.id === a.id) return false;
      if (!a.socket && !b.socket) return d3(a.pos, b.pos) < JoinTol && angDiff(a.yaw, b.yaw + 180) < 10;
      if (a.socket && b.socket && dxz(a.pos, b.pos) < SocketTol && Math.abs(F(b.pos.y - a.pos.y)) < MM1) return b.id < a.id;
      if (a.socket && (!forPier || b.socket)) return dxz(a.pos, b.pos) < SocketTol && b.pos.y > a.pos.y - 0.001 && b.pos.y < a.pos.y + 0.1;
      return false;
    });
  });
}

// ───────── 置いたときの姿 ─────────

export function onFloor(d, flip, at, yaw) {
  const pl = placement({ part: d.id, flip, yaw: norm(yaw) });
  const c = local(d, centre(d), flip), r = rot(yaw, { x: c.x, y: 0, z: c.z });
  return setPos(pl, { x: at.x - r.x, y: -localBottom(d, flip), z: at.z - r.z });
}
function attach(d, flip, mine, t) {
  const p = portsFor(d, flip)[mine], yaw = norm(t.yaw + 180 - p.yaw);
  return setPos(placement({ part: d.id, flip, yaw }), sub(t.pos, rot(yaw, p.pos)));
}
const nearer = (a, b, near) => angDiff(a, near) <= angDiff(b, near) ? a : b;
function seat(d, flip, mine, s, nearYaw) {
  const p = portsFor(d, flip)[mine], yaw = nearer(norm(s.yaw - p.yaw), norm(s.yaw + 180 - p.yaw), nearYaw);
  const pos = sub(s.pos, rot(yaw, p.pos)); pos.y = F(F(s.pos.y + seatOffset(d, p)) - p.pos.y);
  return setPos(placement({ part: d.id, flip, yaw }), pos);
}
function pierAt(d, mine, top, axisYaw, nearYaw, baseY) {
  const s = d.sockets[mine], yaw = nearer(norm(axisYaw - s.yaw), norm(axisYaw + 180 - s.yaw), nearYaw);
  const pos = sub(top, rot(yaw, s.pos)); pos.y = baseY - d.min.y;
  return setPos(placement({ part: d.id, yaw }), pos);
}

const hasBuiltIn = d => d.id.startsWith('r_023') || d.id === 'r_113';
const slotted = d => d.id.startsWith('r_101') || d.id.startsWith('r_103');
const SetoTowers = [0.230, 0.660].map(x => ({ x: F(x), y: F(0.066), z: F(0.0475) }));
const builtInPiers = (w, db, ex) => memo(w, ex, 'built', () => findBuiltIn(w, db, ex));
function findBuiltIn(w, db, ex) {
  const list = [];
  for (const [pl, d] of each(w, db, ex)) {
    if (!hasBuiltIn(d)) continue;
    const ports = portsFor(d, pl.flip);
    if (!ports.length) continue;
    const top = Math.max(...ports.map(q => q.pos.y)), bottom = localBottom(d, pl.flip), railYaw = norm(pl.yaw + ports[ports.length - 1].yaw);
    const put = (v, yaw, extra) => { const joint = toWorld(pl, v); list.push({ joint, bottom: { ...joint, y: F(joint.y - F(v.y - bottom)) }, yaw, id: pl.id, extra }); };
    for (const q of ports) if (q.pos.y >= top - 0.001) put(q.pos, norm(pl.yaw + q.yaw), false);
    if (d.id === 'r_113') for (const t of SetoTowers) put(t, railYaw, true);
  }
  return list;
}

/** 点の真下にある小物（机・タイル・建物）の一番高い上面。無ければ床 0。 */
export function groundAt(w, db, p, ex = null, below = Infinity) {
  let y = 0;
  for (const [pl, d] of each(w, db, ex)) {
    if (!(d.kind === 'prop' || (d.kind === 'track' && d.sockets.length)) || d.id === 'text_plain') continue;   // 床に貼った文字の上に置いても、浮かない
    const l = rot(-pl.yaw, { x: p.x - pl.x, y: 0, z: p.z - pl.z });
    if (l.x < d.min.x || l.x > d.max.x || l.z < d.min.z || l.z > d.max.z) continue;
    const top = F(pl.y + d.max.y);
    if (top <= F(below + F(1e-5))) y = Math.max(y, top);
  }
  return y;
}
function supportBelow(w, db, p, ex) {
  let y = groundAt(w, db, p, ex, F(p.y - MM3));
  for (const [pl, d] of each(w, db, ex)) {
    if (!d.sockets.length) continue;
    for (const s of portsOf(pl, d)) if (s.socket && dxz(s.pos, p) < SocketTol && s.pos.y < F(p.y - MM3)) y = Math.max(y, s.pos.y);
  }
  return y;
}

// ───────── 吸い付く ─────────

const miss = free => ({ snapped: false, pose: free });

function snapRoads(w, db, d, free, ex) {
  let res = miss(free), best = settings.radius;
  if (!d.roads.length || (free.flip && d.flippable)) return [res, best];
  const targets = freeRoads(w, db, ex);
  if (d.id.startsWith('r_21')) {   // モータートミカのどうろは瀬戸大橋の空いた端にも載る
    const rails = freePorts(w, db, ex).filter(q => !q.socket);
    for (const b of builtInPiers(w, db, ex))
      if (!b.extra && w.items.get(b.id)?.part === 'r_113' && rails.some(q => d3(q.pos, b.joint) < 0.002) && !targets.some(q => d3(q.pos, b.joint) < JoinTol))
        targets.push({ id: b.id, i: -1, road: true, pos: b.joint, yaw: b.yaw });
  }
  d.roads.forEach((p, i) => {
    const at = toWorld(free, p.pos);
    for (const t of targets) {
      const dist = dxz(at, t.pos);
      if (dist >= best) continue;
      best = dist;
      const yaw = norm(t.yaw + 180 - p.yaw);
      res = { snapped: true, target: t, mine: i, pose: setPos(placement({ part: d.id, flip: free.flip, yaw }), sub(t.pos, rot(yaw, p.pos))) };
    }
  });
  return [res, best];
}

function snapLinks(w, db, d, free, ex) {
  let res = miss(free), best = settings.radius;
  const half = Math.max(...d.links.map(q => Math.abs(q.pos.z))), c = centre(d), Z = { x: 0, y: 0, z: 1 };
  const tryAt = (pos, yaw, t) => {
    const dist = dxz(free, pos);
    if (dist >= best) return;
    best = dist;
    if (angDiff(yaw, free.yaw) > 90) yaw = norm(yaw + 180);
    res = { snapped: true, target: t, mine: 0, pose: setPos(placement({ part: d.id, flip: free.flip, yaw }), sub(pos, rot(yaw, c))) };
  };
  const mul = (v, k) => ({ x: F(v.x * k), y: F(v.y * k), z: F(v.z * k) });
  for (const [pl, od] of each(w, db, ex)) {
    if (od.id === d.id) od.links.forEach((l, i) => {
      const yaw = norm(pl.yaw + l.yaw), t = { id: pl.id, i, pos: toWorld(pl, l.pos), yaw };
      tryAt(add(t.pos, mul(rot(yaw, Z), half)), yaw, t);
    });
    else if (od.kind === 'track') for (const t of portsOf(pl, od)) {
      if (t.socket || dxz(t.pos, free) > 0.2) continue;   // 遠いつなぎ目は調べない
      const dir = rot(t.yaw, Z), side = rot(t.yaw + 90, Z);
      for (const off of IslandRailOffsets) for (const a of [-1, 1]) for (const b of [-1, 1]) tryAt(add(add(t.pos, mul(dir, half * a)), mul(side, off * b)), t.yaw, t);
    }
  }
  return res;
}

const square = yaw => Math.abs(norm(yaw) - Math.round(norm(yaw) / 90) * 90) < 0.5;
export function rect(pl, d) {
  const a = local(d, d.min, pl.flip), b = local(d, d.max, pl.flip), r = [Infinity, Infinity, -Infinity, -Infinity];
  for (const x of [a.x, b.x]) for (const z of [a.z, b.z]) { const q = toWorld(pl, { x, y: 0, z }); r[0] = Math.min(r[0], q.x); r[1] = Math.min(r[1], q.z); r[2] = Math.max(r[2], q.x); r[3] = Math.max(r[3], q.z); }
  return r;
}
const bodySnap = d => d.id === 'r_127';
function snapEdges(w, db, d, free, ex) {
  if (!square(free.yaw)) return miss(free);
  const me = rect(free, d);
  let bx = EdgeTol, bz = EdgeTol, dx = 0, dz = 0, tx = 0, tz = 0;
  for (const [pl, od] of each(w, db, ex)) {
    if ((od.kind !== 'prop' && !bodySnap(od)) || !square(pl.yaw)) continue;
    const t = rect(pl, od);
    if (me[1] < t[3] + EdgeTol && me[3] > t[1] - EdgeTol) for (const c of [t[2] - me[0], t[0] - me[2], t[0] - me[0], t[2] - me[2]]) if (Math.abs(c) < bx) { bx = Math.abs(c); dx = c; tx = pl.id; }
    if (me[0] < t[2] + EdgeTol && me[2] > t[0] - EdgeTol) for (const c of [t[3] - me[1], t[1] - me[3], t[1] - me[1], t[3] - me[3]]) if (Math.abs(c) < bz) { bz = Math.abs(c); dz = c; tz = pl.id; }
  }
  if (!tx && !tz) return miss(free);
  return { snapped: true, edge: true, target: { id: tx || tz }, pose: { ...free, x: free.x + dx, z: free.z + dz } };
}

export function snap(w, db, d, free, ex = null, freeList = null) {
  let [res, best] = snapRoads(w, db, d, free, ex);
  if (d.kind === 'prop' && d.links.length) { const l = snapLinks(w, db, d, free, ex); if (l.snapped) return l; }
  if (d.kind === 'prop') return res.snapped ? res : snapEdges(w, db, d, free, ex);
  if (!res.snapped) best = settings.radius;
  if (d.kind === 'track') {
    const targets = freeList || freePorts(w, db, ex), mine = portsFor(d, free.flip);
    let bestDy = Infinity;
    const topY = mine.length ? Math.max(...mine.map(q => q.pos.y)) : 0;
    mine.forEach((p, i) => {
      if (!portUsable(d, free.flip, i)) return;
      const own = hasBuiltIn(d) && p.pos.y >= topY - 0.001, at = toWorld(free, p.pos);
      for (const t of targets) {
        const dist = F(dxz(at, t.pos) + (t.socket ? MM2 : 0));
        if (dist >= settings.radius) continue;
        const dy = Math.abs(at.y - t.pos.y);
        const better = Math.abs(dist - best) <= 0.003 && bestDy !== Infinity ? (dy < bestDy - 0.01 || (Math.abs(dy - bestDy) <= 0.01 && dist < best)) : dist < best;
        if (!better) continue;
        best = dist; bestDy = dy;
        res = { snapped: true, target: t, mine: i, pose: t.socket ? seat(d, free.flip, i, t, free.yaw) : attach(d, free.flip, i, t) };
        if (own && t.socket) res.pose.y += p.pos.y;
      }
    });
  } else if (d.kind === 'pier') {
    const builtIn = builtInPiers(w, db, ex);
    const targets = memo(w, ex, 'under', () => {
      const list = freePorts(w, db, ex, true).filter(q => q.socket && !builtIn.some(b => dxz(b.bottom, q.pos) < SocketTol && Math.abs(b.bottom.y - q.pos.y) < 0.002));
      for (const [pl, od] of each(w, db, ex)) if (od.kind === 'track') for (const p of portsOf(pl, od)) if (!p.socket) list.push(p);
      for (const b of builtIn) if (b.extra) list.push({ id: b.id, i: -1, pos: b.joint, yaw: b.yaw });
      return list;
    });
    d.sockets.forEach((s, j) => {
      const height = F(s.pos.y - d.min.y), at = toWorld(free, s.pos);
      for (const t of targets) {
        const dist = dxz(at, t.pos);
        if (dist >= best) continue;
        let pose;
        if (t.socket) pose = pierAt(d, j, t.pos, t.yaw, free.yaw, t.pos.y);
        else {
          const floor = supportBelow(w, db, t.pos, ex), b = builtIn.find(q => d3(q.joint, t.pos) < MM3), tp = w.items.get(t.id), td = tp && db.get(tp.part);
          const st = b ? b.bottom.y : F(t.pos.y - (td ? seatOffset(td, portsFor(td, tp.flip)[t.i]) : 0)), reach = F(floor + height);
          if (F(Math.abs(F(reach - st))) <= MM3 || reach < F(st - MM3)) pose = pierAt(d, j, t.pos, t.yaw, free.yaw, floor);
          else if (b) continue;
          else if (slotted(d) && Math.abs(F(floor - st)) <= MM3 && td && F(td.max.y - td.min.y) <= F(0.0105)) pose = pierAt(d, j, t.pos, t.yaw, free.yaw, st);
          else continue;
        }
        best = dist;
        res = { snapped: true, target: t, mine: j, mySocket: true, pose };
      }
    });
  }
  if (!res.snapped && bodySnap(d)) return snapEdges(w, db, d, free, ex);
  return res;
}
