// サーバー（WebHost.cs）と床をそろえる。サーバーの床が正: 自分の操作はすぐ画面に出して送り、届いた姿を当てる。
import { placement } from './world.js';

const LOCAL = /^(localhost|127\.0\.0\.1)(:\d+)?$/, PING = 20000, QUIET = 8000, RETRY = 2000;

/**
 * show(state, why): 'join' = 参加コードを入れる画面（why があれば理由）、'wait' = つないでいる、'on' = 入っている、'lost' = 切れてつなぎ直している。
 * changed(all): 床が変わった（all = 全部入れ替わった）。
 * trains(list): 列車の印（{ id, s: 0 切・1 入・2 脱線, c: [x mm, z mm, 向き, 長さ mm, …] }）。切れたら空。
 */
export function net(world, parts, { show, changed, trains }) {
  let ws = null, code = '', host = location.host, joined = false, seq = 0, acked = 0, again = 0, pinger = 0, quiet = 0;
  const sent = new Map();   // 部品 id → 最後に送った番号。サーバーがそこまで当て終わるまで、届いた姿は古いので当てない

  world.onOps = ids => {
    if (!joined || !ws || ws.readyState !== 1) return;
    for (let i = 0; i < ids.length; i += 400) {
      const n = ++seq, s = ids.slice(i, i + 400).map(id => { sent.set(id, n); const p = world.items.get(id); return p ? { id, gone: false, p } : { id, gone: true }; });
      ws.send(JSON.stringify({ t: 'ops', n, s }));
    }
  };

  function connect() {
    clearTimeout(again);
    const w = ws = new WebSocket((location.protocol === 'https:' && !LOCAL.test(host) ? 'wss://' : 'ws://') + host + '/ws');
    w.onopen = () => w.send(code);
    w.onmessage = e => { if (w === ws) { clearTimeout(quiet); quiet = 0; if (e.data !== 'pong') read(JSON.parse(e.data)); } };
    w.onclose = () => { if (w === ws) lost(); };
  }
  function drop() { const w = ws; ws = null; clearTimeout(again); clearTimeout(quiet); quiet = 0; clearInterval(pinger); trains([]); w?.close(); }
  function lost() {
    drop();
    if (!joined) { show('join', 'server'); return; }
    show('lost');
    again = setTimeout(connect, RETRY);
  }
  function ping() {
    if (!ws || ws.readyState !== 1 || quiet) return;
    ws.send('ping');
    quiet = setTimeout(lost, QUIET);   // 返事がない = 切れている（スマホで画面を消した後など）
  }
  function read(m) {
    if (m.t === 'no') {
      if (joined && m.why !== 'code') { lost(); return; }   // サーバーが会場をひらき直している間は待つ
      drop(); joined = false; show('join', m.why);
    } else if (m.t === 'snap') {
      const first = !joined;
      joined = true; sent.clear(); seq = acked = 0;
      world.block = m.you;
      world.replace(m.items.filter(p => parts.get(p.part)), m.venue);
      clearInterval(pinger); pinger = setInterval(ping, PING);
      show('on'); changed(first);
    } else if (m.t === 'ack') acked = m.n;
    else if (m.t === 'ops') {
      const list = [];
      for (const s of m.s) {
        if ((sent.get(s.id) || 0) > acked) continue;
        sent.delete(s.id);
        if (s.gone) list.push([s.id, null]); else if (parts.get(s.p.part)) list.push([s.id, placement({ ...s.p, id: s.id })]);
      }
      if (world.force(list)) changed(false);
    } else if (m.t === 'trains') trains(m.v);
    else if (m.t === 'venue') { world.venue = m.venue; world.version++; changed(false); }
  }
  addEventListener('visibilitychange', () => { if (!document.hidden && joined) ping(); });
  return {
    /** at: サーバーの住所（無ければ、この画面を配った所）。 */
    join(c, at) { drop(); joined = false; code = c; host = at || location.host; show('wait'); connect(); },
    leave() { drop(); joined = false; world.replace([]); changed(true); show('join'); },
  };
}
