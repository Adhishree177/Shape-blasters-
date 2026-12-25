const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const W = 960, H = 600, TICK = 1000 / 30;
const MATCH_SECONDS = 180, MAX_PLAYERS = 6;
const COLORS = ['#4cc9f0', '#f72585', '#ffd166', '#06d6a0', '#b388ff', '#ff9f1c'];
const SHAPES = ['circle', 'triangle', 'square', 'diamond', 'circle', 'square'];
const WALLS = [
  { x: 200, y: 150, w: 30, h: 120 }, { x: 730, y: 330, w: 30, h: 120 },
  { x: 440, y: 260, w: 80, h: 80 }, { x: 200, y: 420, w: 120, h: 30 },
  { x: 640, y: 150, w: 120, h: 30 }
];

// ---------- tiny static file server ----------
const server = http.createServer((req, res) => {
  let file = req.url.split('?')[0];
  if (file === '/') file = '/index.html';
  const full = path.join(__dirname, 'public', path.normalize(file));
  if (!full.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    const type = full.endsWith('.html') ? 'text/html' : 'text/plain';
    res.writeHead(200, { 'Content-Type': type });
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
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c;
  do { c = ''; for (let i = 0; i < 4; i++) c += letters[Math.floor(Math.random() * letters.length)]; }
  while (rooms.has(c));
  return c;
}
function cleanName(n) {
  return String(n || 'Player').replace(/[^\w \-]/g, '').trim().slice(0, 12) || 'Player';
}

// ---------- rooms ----------
function createRoom() {
  const room = {
    code: makeCode(), players: new Map(), bullets: [], pickups: [],
    state: 'lobby', timeLeft: MATCH_SECONDS, host: null, events: []
  };
  rooms.set(room.code, room);
  return room;
}
function spawnPlayer(p) {
  do { p.x = rand(40, W - 40); p.y = rand(40, H - 40); } while (hitWall(p.x, p.y, 30));
  p.hp = 100; p.cd = 0; p.rapid = 0; p.inv = 60;
}
function addPlayer(room, ws, name) {
  const used = new Set([...room.players.values()].map(p => p.slot));
  let slot = 0; while (used.has(slot)) slot++;
  const p = {
    id: nextId++, ws, name: cleanName(name), slot, color: COLORS[slot], shape: SHAPES[slot],
    x: 0, y: 0, ang: 0, hp: 100, cd: 0, rapid: 0, inv: 0, score: 0, deaths: 0,
    input: { up: 0, down: 0, left: 0, right: 0, shoot: 0, ang: 0 }, lastMsg: 0
  };
  spawnPlayer(p);
  room.players.set(p.id, p);
  if (!room.host) room.host = p.id;
  ws.player = p; ws.room = room;
  return p;
}
function removePlayer(ws) {
  const room = ws.room, p = ws.player;
  if (!room || !p) return;
  room.players.delete(p.id);
  if (room.host === p.id) {
    const next = room.players.keys().next();
    room.host = next.done ? null : next.value;
  }
  if (room.players.size === 0) rooms.delete(room.code);
}
function startMatch(room) {
  room.state = 'play'; room.timeLeft = MATCH_SECONDS;
  room.bullets = []; room.pickups = [];
  for (const p of room.players.values()) { p.score = 0; p.deaths = 0; spawnPlayer(p); }
}

// ---------- game tick ----------
function tickRoom(room) {
  if (room.state !== 'play') return;
  const dt = 1 / 30;
  room.timeLeft -= dt;
  if (room.timeLeft <= 0) {
    room.state = 'over';
    room.events.push({ t: 'over' });
    return;
  }
  if (Math.random() < 0.02 && room.pickups.length < 3) {
    const px = rand(60, W - 60), py = rand(60, H - 60);
    if (!hitWall(px, py, 14)) room.pickups.push({ x: px, y: py, kind: Math.random() < 0.5 ? 'hp' : 'rapid' });
  }
  for (const p of room.players.values()) {
    const i = p.input;
    if (p.cd > 0) p.cd--; if (p.rapid > 0) p.rapid--; if (p.inv > 0) p.inv--;
    let dx = i.right - i.left, dy = i.down - i.up;
    const len = Math.hypot(dx, dy);
    if (len) {
      dx = dx / len * 5.2; dy = dy / len * 5.2;
      if (!hitWall(p.x + dx, p.y, 16) && p.x + dx > 16 && p.x + dx < W - 16) p.x += dx;
      if (!hitWall(p.x, p.y + dy, 16) && p.y + dy > 16 && p.y + dy < H - 16) p.y += dy;
    }
    p.ang = i.ang;
    if (i.shoot && p.cd <= 0) {
      p.cd = p.rapid > 0 ? 3 : 8;
      room.bullets.push({
        x: p.x + Math.cos(p.ang) * 16, y: p.y + Math.sin(p.ang) * 16,
        vx: Math.cos(p.ang) * 18, vy: Math.sin(p.ang) * 18, owner: p.id, color: p.color, life: 35
      });
      room.events.push({ t: 'shot', id: p.id });
    }
  }
  for (const b of room.bullets) {
    b.x += b.vx; b.y += b.vy; b.life--;
    if (hitWall(b.x, b.y, 3)) b.life = 0;
    for (const p of room.players.values()) {
      if (p.id === b.owner || p.inv > 0 || b.life <= 0) continue;
      if (Math.hypot(p.x - b.x, p.y - b.y) < 16) {
        b.life = 0; p.hp -= 20;
        room.events.push({ t: 'hit', x: b.x, y: b.y, color: p.color });
        if (p.hp <= 0) {
          const k = room.players.get(b.owner);
          if (k) k.score++;
          p.deaths++;
          room.events.push({ t: 'kill', x: p.x, y: p.y, color: p.color });
          spawnPlayer(p);
        }
      }
    }
  }
  room.bullets = room.bullets.filter(b => b.life > 0 && b.x > 0 && b.x < W && b.y > 0 && b.y < H);
  for (const pk of room.pickups) {
    for (const p of room.players.values()) {
      if (Math.hypot(p.x - pk.x, p.y - pk.y) < 26) {
        if (pk.kind === 'hp') p.hp = Math.min(100, p.hp + 40); else p.rapid = 150;
        pk.got = true;
        room.events.push({ t: 'pickup' });
      }
    }
  }
  room.pickups = room.pickups.filter(pk => !pk.got);
}

function snapshot(room) {
  return JSON.stringify({
    t: 'state', state: room.state, code: room.code, time: Math.max(0, Math.round(room.timeLeft)),
    host: room.host,
    players: [...room.players.values()].map(p => ({
      id: p.id, name: p.name, color: p.color, shape: p.shape, x: Math.round(p.x), y: Math.round(p.y),
      ang: +p.ang.toFixed(2), hp: p.hp, score: p.score, deaths: p.deaths, rapid: p.rapid > 0, inv: p.inv > 0
    })),
    bullets: room.bullets.map(b => ({ x: Math.round(b.x), y: Math.round(b.y), c: b.color })),
    pickups: room.pickups,
    events: room.events
  });
}

setInterval(() => {
  for (const room of rooms.values()) {
    tickRoom(room);
    const msg = snapshot(room);
    room.events = [];
    for (const p of room.players.values()) if (p.ws.readyState === 1) p.ws.send(msg);
  }
}, TICK);

// ---------- connections ----------
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

wss.on('connection', ws => {
  ws.msgCount = 0;
  const reset = setInterval(() => { ws.msgCount = 0; }, 1000);

  ws.on('message', raw => {
    if (++ws.msgCount > 90) return;            // basic flood protection
    if (raw.length > 400) return;
    let m; try { m = JSON.parse(raw); } catch { return; }

    if (m.t === 'create') {
      if (ws.room) return;
      const room = createRoom();
      const p = addPlayer(room, ws, m.name);
      send(ws, { t: 'joined', id: p.id, code: room.code });
    }
    else if (m.t === 'join') {
      if (ws.room) return;
      const code = String(m.code || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room) return send(ws, { t: 'error', msg: 'Room not found. Check the code.' });
      if (room.players.size >= MAX_PLAYERS) return send(ws, { t: 'error', msg: 'That room is full.' });
      const p = addPlayer(room, ws, m.name);
      send(ws, { t: 'joined', id: p.id, code: room.code });
    }
    else if (m.t === 'input' && ws.player) {
      const i = ws.player.input;
      i.up = m.up ? 1 : 0; i.down = m.down ? 1 : 0; i.left = m.left ? 1 : 0; i.right = m.right ? 1 : 0;
      i.shoot = m.shoot ? 1 : 0;
      if (typeof m.ang === 'number' && isFinite(m.ang)) i.ang = m.ang;
    }
    else if (m.t === 'start' && ws.room) {
      const room = ws.room;
      if (room.host === ws.player.id && room.state !== 'play') startMatch(room);
    }
    else if (m.t === 'lobby' && ws.room) {
      const room = ws.room;
      if (room.host === ws.player.id && room.state === 'over') room.state = 'lobby';
    }
  });

  ws.on('close', () => { clearInterval(reset); removePlayer(ws); });
  ws.on('error', () => {});
});

server.listen(PORT, () => console.log('Shape Blasters running on port ' + PORT));
