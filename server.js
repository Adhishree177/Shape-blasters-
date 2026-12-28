const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const W = 960, H = 600, TICK = 1000 / 30;
const MATCH_SECONDS = 180, MAX_PLAYERS = 6;
const COLORS = ['#4cc9f0', '#f72585', '#ffd166', '#06d6a0', '#b388ff', '#ff9f1c'];
const HEROES = {
  larry:  { name: 'Laddoo Larry',   speed: 3.9, hp: 160, power: 'snack' },
  chai:   { name: 'Captain Chai',   speed: 5.0, hp: 100, power: 'tea' },
  jugaad: { name: 'Sir Jugaad',     speed: 5.8, hp: 90,  power: 'decoy' },
  auntie: { name: 'Auntie Sharma',  speed: 6.6, hp: 75,  power: 'slipper' },
  prof:   { name: 'Professor Pop',  speed: 4.6, hp: 80,  power: 'bubble' }
};
const GUNS = {
  blaster: { cost: 0,  cd: 8,  speed: 18, life: 35, dmg: 20, count: 1, spread: 0 },
  shotgun: { cost: 5,  cd: 16, speed: 16, life: 20, dmg: 13, count: 3, spread: 0.22 },
  pistol:  { cost: 5,  cd: 3,  speed: 17, life: 30, dmg: 8,  count: 1, spread: 0.06 },
  sniper:  { cost: 8,  cd: 28, speed: 30, life: 40, dmg: 55, count: 1, spread: 0 },
  bouncy:  { cost: 10, cd: 12, speed: 14, life: 60, dmg: 18, count: 1, spread: 0, bounce: true },
  rocket:  { cost: 15, cd: 40, speed: 11, life: 50, dmg: 30, count: 1, spread: 0, blast: 70 }
};
const GUN_KEYS = ['blaster', 'shotgun', 'pistol', 'sniper', 'bouncy', 'rocket'];
const BOT_NAMES = ['Bot Bunty', 'Bot Pinky', 'Bot Tinku', 'Bot Chintu', 'Bot Golu'];
const WALLS = [
  { x: 200, y: 150, w: 30, h: 120 }, { x: 730, y: 330, w: 30, h: 120 },
  { x: 440, y: 260, w: 80, h: 80 }, { x: 200, y: 420, w: 120, h: 30 },
  { x: 640, y: 150, w: 120, h: 30 }
];

const server = http.createServer((req, res) => {
  let file = req.url.split('?')[0];
  if (file === '/') file = '/index.html';
  const full = path.join(__dirname, 'public', path.normalize(file));
  if (!full.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': full.endsWith('.html') ? 'text/html' : 'text/plain' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });
const rooms = new Map();
let nextId = 1;
const rand = (a, b) => Math.random() * (b - a) + a;

function hitWall(x, y, r) {
  for (const w of WALLS) {
    const cx = Math.max(w.x, Math.min(x, w.x + w.w));
    const cy = Math.max(w.y, Math.min(y, w.y + w.h));
    if ((x - cx) ** 2 + (y - cy) ** 2 < r * r) return true;
  }
  return false;
}
function makeCode() {
  const L = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c;
  do { c = ''; for (let i = 0; i < 4; i++) c += L[Math.floor(Math.random() * L.length)]; } while (rooms.has(c));
  return c;
}
function cleanName(n) { return String(n || 'Player').replace(/[^\w \-]/g, '').trim().slice(0, 12) || 'Player'; }

function createRoom(solo) {
  const room = { code: makeCode(), solo: !!solo, players: new Map(), bullets: [], pickups: [], zones: [], state: 'lobby', timeLeft: MATCH_SECONDS, host: null, events: [], winner: null };
  rooms.set(room.code, room);
  return room;
}
function spawnPlayer(p) {
  const h = HEROES[p.hero];
  do { p.x = rand(40, W - 40); p.y = rand(40, H - 40); } while (hitWall(p.x, p.y, 30));
  p.maxhp = h.hp; p.hp = h.hp; p.cd = 0; p.inv = 60; p.slow = 0; p.powerCd = 0;
}
function newPlayer(room, ws, name, isBot) {
  const used = new Set([...room.players.values()].map(p => p.slot));
  let slot = 0; while (used.has(slot)) slot++;
  const heroKeys = Object.keys(HEROES);
  const p = {
    id: nextId++, ws, bot: !!isBot, name: cleanName(name), slot, color: COLORS[slot % 6],
    hero: heroKeys[Math.floor(Math.random() * heroKeys.length)],
    x: 0, y: 0, ang: 0, hp: 100, maxhp: 100, cd: 0, inv: 0, slow: 0, powerCd: 0,
    coins: 0, gun: 'blaster', owned: ['blaster'], score: 0, deaths: 0,
    input: { up: 0, down: 0, left: 0, right: 0, shoot: 0, ang: 0, power: 0 },
    ai: { t: 0, mx: 0, my: 0 }
  };
  spawnPlayer(p);
  room.players.set(p.id, p);
  if (!isBot && !room.host) room.host = p.id;
  if (ws) { ws.player = p; ws.room = room; }
  return p;
}
function removePlayer(ws) {
  const room = ws.room, p = ws.player;
  if (!room || !p) return;
  room.players.delete(p.id);
  const humans = [...room.players.values()].filter(x => !x.bot);
  if (humans.length === 0) { rooms.delete(room.code); return; }
  if (room.host === p.id) room.host = humans[0].id;
}
function startMatch(room) {
  room.state = 'play'; room.timeLeft = MATCH_SECONDS; room.bullets = []; room.pickups = []; room.zones = []; room.winner = null;
  if (room.solo) {
    for (const p of [...room.players.values()]) if (p.bot) room.players.delete(p.id);
    for (let i = 0; i < 3; i++) newPlayer(room, null, BOT_NAMES[i], true);
  }
  for (const p of room.players.values()) { p.score = 0; p.deaths = 0; p.coins = 0; p.gun = 'blaster'; p.owned = ['blaster']; spawnPlayer(p); }
}

function fire(room, p) {
  const g = GUNS[p.gun];
  p.cd = g.cd;
  for (let i = 0; i < g.count; i++) {
    const off = g.count === 1 ? rand(-g.spread, g.spread) : (i - 1) * g.spread;
    const a = p.ang + off;
    room.bullets.push({ x: p.x + Math.cos(a) * 16, y: p.y + Math.sin(a) * 16, vx: Math.cos(a) * g.speed, vy: Math.sin(a) * g.speed, owner: p.id, color: p.color, life: g.life, gun: p.gun, dmg: g.dmg, bounce: !!g.bounce, blast: g.blast || 0, kind: 'bullet' });
  }
  room.events.push({ t: 'shot', id: p.id });
}
function hurt(room, victim, dmg, ownerId) {
  if (victim.inv > 0) return;
  victim.hp -= dmg;
  room.events.push({ t: 'hit', x: victim.x, y: victim.y, color: victim.color });
  if (victim.hp <= 0) {
    const k = room.players.get(ownerId);
    if (k && k.id !== victim.id) { k.score++; k.coins += 2; }
    victim.deaths++;
    room.events.push({ t: 'kill', x: victim.x, y: victim.y, color: victim.color });
    spawnPlayer(victim);
  }
}
function usePower(room, p) {
  if (p.powerCd > 0) return;
  const pw = HEROES[p.hero].power;
  p.powerCd = 240;
  room.events.push({ t: 'power', id: p.id, hero: p.hero });
  if (pw === 'snack') p.hp = Math.min(p.maxhp, p.hp + 45);
  else if (pw === 'tea') room.zones.push({ kind: 'tea', x: p.x, y: p.y, r: 90, life: 60, owner: p.id });
  else if (pw === 'decoy') room.zones.push({ kind: 'decoy', x: p.x, y: p.y, r: 16, life: 150, owner: p.id, color: p.color, hero: p.hero });
  else if (pw === 'slipper') room.bullets.push({ x: p.x, y: p.y, vx: Math.cos(p.ang) * 13, vy: Math.sin(p.ang) * 13, owner: p.id, color: '#ff9f1c', life: 70, dmg: 40, bounce: true, blast: 0, kind: 'slipper' });
  else if (pw === 'bubble') room.bullets.push({ x: p.x, y: p.y, vx: Math.cos(p.ang) * 9, vy: Math.sin(p.ang) * 9, owner: p.id, color: '#9be7ff', life: 50, dmg: 10, bounce: false, blast: 0, kind: 'bubble' });
}
function botThink(room, p) {
  let target = null, bd = 1e9;
  for (const o of room.players.values()) {
    if (o === p) continue;
    const d = Math.hypot(o.x - p.x, o.y - p.y);
    if (d < bd) { bd = d; target = o; }
  }
  const i = p.input;
  i.up = i.down = i.left = i.right = i.shoot = i.power = 0;
  p.ai.t--;
  if (p.ai.t <= 0) { p.ai.t = rand(25, 70); p.ai.mx = rand(-1, 1); p.ai.my = rand(-1, 1); }
  if (!target) return;
  const aim = Math.atan2(target.y - p.y, target.x - p.x) + rand(-0.3, 0.3);
  i.ang = aim;
  let mx = p.ai.mx, my = p.ai.my;
  if (bd > 260) { mx += Math.cos(aim) * 1.5; my += Math.sin(aim) * 1.5; }
  if (bd < 120) { mx -= Math.cos(aim); my -= Math.sin(aim); }
  i.right = mx > 0.3 ? 1 : 0; i.left = mx < -0.3 ? 1 : 0; i.down = my > 0.3 ? 1 : 0; i.up = my < -0.3 ? 1 : 0;
  if (bd < 450 && Math.random() < 0.18) i.shoot = 1;
  if (bd < 300 && Math.random() < 0.01) i.power = 1;
  for (let g = GUN_KEYS.length - 1; g > 0; g--) {
    const k = GUN_KEYS[g];
    if (!p.owned.includes(k) && p.coins >= GUNS[k].cost && Math.random() < 0.02) { p.coins -= GUNS[k].cost; p.owned.push(k); p.gun = k; break; }
  }
}

function tickRoom(room) {
  if (room.state !== 'play') return;
  room.timeLeft -= 1 / 30;
  if (room.timeLeft <= 0) {
    room.state = 'over';
    const best = [...room.players.values()].sort((a, b) => b.score - a.score)[0];
    room.winner = best ? { id: best.id, hero: best.hero } : null;
    room.events.push({ t: 'over', hero: best ? best.hero : 'chai' });
    return;
  }
  if (Math.random() < 0.03 && room.pickups.length < 5) {
    const px = rand(60, W - 60), py = rand(60, H - 60);
    if (!hitWall(px, py, 14)) room.pickups.push({ x: px, y: py, kind: Math.random() < 0.7 ? 'coin' : 'hp' });
  }
  for (const p of room.players.values()) {
    if (p.bot) botThink(room, p);
    const i = p.input, h = HEROES[p.hero];
    if (p.cd > 0) p.cd--; if (p.inv > 0) p.inv--; if (p.powerCd > 0) p.powerCd--; if (p.slow > 0) p.slow--;
    const sp = h.speed * (p.slow > 0 ? 0.45 : 1);
    let dx = i.right - i.left, dy = i.down - i.up;
    const len = Math.hypot(dx, dy);
    if (len) {
      dx = dx / len * sp; dy = dy / len * sp;
      if (!hitWall(p.x + dx, p.y, 16) && p.x + dx > 16 && p.x + dx < W - 16) p.x += dx;
      if (!hitWall(p.x, p.y + dy, 16) && p.y + dy > 16 && p.y + dy < H - 16) p.y += dy;
    }
    p.ang = i.ang;
    if (i.shoot && p.cd <= 0) fire(room, p);
    if (i.power) usePower(room, p);
  }
  for (const z of room.zones) {
    z.life--;
    if (z.kind === 'tea' && z.life % 10 === 0) {
      for (const p of room.players.values()) {
        if (p.id !== z.owner && Math.hypot(p.x - z.x, p.y - z.y) < z.r) hurt(room, p, 7, z.owner);
      }
    }
  }
  room.zones = room.zones.filter(z => z.life > 0);
  for (const b of room.bullets) {
    b.x += b.vx; b.y += b.vy; b.life--;
    if (hitWall(b.x, b.y, 3) || b.x < 0 || b.x > W || b.y < 0 || b.y > H) {
      if (b.bounce) {
        if (b.x < 0 || b.x > W) b.vx *= -1; else if (b.y < 0 || b.y > H) b.vy *= -1; else { b.vx *= -1; b.vy *= -1; }
        b.x += b.vx * 2; b.y += b.vy * 2;
      } else { b.life = 0; if (b.blast) explode(room, b); }
    }
    if (b.life <= 0) { if (b.blast) explode(room, b); continue; }
    for (const p of room.players.values()) {
      if (p.id === b.owner || b.life <= 0) continue;
      if (Math.hypot(p.x - b.x, p.y - b.y) < 17) {
        b.life = 0;
        if (b.kind === 'bubble') p.slow = 150;
        if (b.blast) explode(room, b); else hurt(room, p, b.dmg, b.owner);
      }
    }
  }
  room.bullets = room.bullets.filter(b => b.life > 0);
  for (const pk of room.pickups) {
    for (const p of room.players.values()) {
      if (pk.got) continue;
      if (Math.hypot(p.x - pk.x, p.y - pk.y) < 26) {
        if (pk.kind === 'coin') p.coins++; else p.hp = Math.min(p.maxhp, p.hp + 40);
        pk.got = true;
        room.events.push({ t: 'pickup', id: p.id, kind: pk.kind });
      }
    }
  }
  room.pickups = room.pickups.filter(pk => !pk.got);
}
function explode(room, b) {
  room.events.push({ t: 'boom', x: b.x, y: b.y });
  for (const p of room.players.values()) {
    if (p.id !== b.owner && Math.hypot(p.x - b.x, p.y - b.y) < b.blast) hurt(room, p, b.dmg, b.owner);
  }
  b.life = 0;
}

function snapshot(room) {
  return JSON.stringify({
    t: 'state', state: room.state, code: room.code, solo: room.solo, time: Math.max(0, Math.round(room.timeLeft)), host: room.host, winner: room.winner,
    players: [...room.players.values()].map(p => ({
      id: p.id, name: p.name, bot: p.bot, color: p.color, hero: p.hero, x: Math.round(p.x), y: Math.round(p.y), ang: +p.ang.toFixed(2),
      hp: p.hp, maxhp: p.maxhp, gun: p.gun, owned: p.owned, coins: p.coins, score: p.score, deaths: p.deaths, inv: p.inv > 0, slow: p.slow > 0, powerCd: p.powerCd
    })),
    bullets: room.bullets.map(b => ({ x: Math.round(b.x), y: Math.round(b.y), c: b.color, k: b.kind })),
    zones: room.zones.map(z => ({ kind: z.kind, x: Math.round(z.x), y: Math.round(z.y), r: z.r, color: z.color, hero: z.hero })),
    pickups: room.pickups,
    events: room.events
  });
}

setInterval(() => {
  for (const room of rooms.values()) {
    tickRoom(room);
    const msg = snapshot(room);
    room.events = [];
    for (const p of room.players.values()) if (p.ws && p.ws.readyState === 1) p.ws.send(msg);
  }
}, TICK);

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

wss.on('connection', ws => {
  ws.msgCount = 0;
  const reset = setInterval(() => { ws.msgCount = 0; }, 1000);
  ws.on('message', raw => {
    if (++ws.msgCount > 90) return;
    if (raw.length > 400) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'create') {
      if (ws.room) return;
      const room = createRoom(m.solo);
      const p = newPlayer(room, ws, m.name, false);
      send(ws, { t: 'joined', id: p.id, code: room.code });
    } else if (m.t === 'join') {
      if (ws.room) return;
      const room = rooms.get(String(m.code || '').toUpperCase().trim());
      if (!room || room.solo) return send(ws, { t: 'error', msg: 'Room not found. Check the code.' });
      if (room.players.size >= MAX_PLAYERS) return send(ws, { t: 'error', msg: 'That room is full.' });
      const p = newPlayer(room, ws, m.name, false);
      send(ws, { t: 'joined', id: p.id, code: room.code });
    } else if (m.t === 'hero' && ws.player && ws.room.state !== 'play') {
      if (HEROES[m.hero]) { ws.player.hero = m.hero; spawnPlayer(ws.player); }
    } else if (m.t === 'buy' && ws.player && ws.room.state === 'play') {
      const p = ws.player, k = m.gun;
      if (!GUNS[k]) return;
      if (p.owned.includes(k)) p.gun = k;
      else if (p.coins >= GUNS[k].cost) { p.coins -= GUNS[k].cost; p.owned.push(k); p.gun = k; }
    } else if (m.t === 'input' && ws.player) {
      const i = ws.player.input;
      i.up = m.up ? 1 : 0; i.down = m.down ? 1 : 0; i.left = m.left ? 1 : 0; i.right = m.right ? 1 : 0;
      i.shoot = m.shoot ? 1 : 0; i.power = m.power ? 1 : 0;
      if (typeof m.ang === 'number' && isFinite(m.ang)) i.ang = m.ang;
    } else if (m.t === 'start' && ws.room) {
      const room = ws.room;
      if (room.host === ws.player.id && room.state !== 'play') startMatch(room);
    } else if (m.t === 'lobby' && ws.room) {
      const room = ws.room;
      if (room.host === ws.player.id && room.state === 'over') room.state = 'lobby';
    }
  });
  ws.on('close', () => { clearInterval(reset); removePlayer(ws); });
  ws.on('error', () => {});
});

server.listen(PORT, () => console.log('Shape Blasters running on port ' + PORT));
