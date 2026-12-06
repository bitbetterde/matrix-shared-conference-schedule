// A tiny fake Matrix homeserver for local development. It implements only what the app uses:
// login, /sync, state events, joined_members and createRoom. Nothing is persisted.
//
//   npm run mock      then log in at http://localhost:8008 with any username and the password "demo"

import http from 'node:http';

const PORT = 8008;
const SERVER_NAME = 'localhost';
const SCHEDULE_URL = 'https://api.events.ccc.de/congress/2026/schedule.json';
const SELECTION = 'de.bitbetter.conference_schedule.selection';
const CONFIG = 'de.bitbetter.conference_schedule.config';
const PASSWORD = 'demo';

let pos = 0;
let nextId = 0;
const rooms = new Map(); // roomId -> { state: Map<"type|key", event>, members: Map<userId, displayName> }
const tokens = new Map(); // token -> userId
let waiters = [];

const uid = (name) => `@${name}:${SERVER_NAME}`;

function setState(roomId, sender, type, stateKey, content) {
  const ev = {
    type,
    state_key: stateKey,
    sender,
    content,
    event_id: `$mock${++nextId}`,
    origin_server_ts: Date.now(),
    pos: ++pos,
  };
  rooms.get(roomId).state.set(`${type}|${stateKey}`, ev);
  for (const wake of waiters) wake();
  waiters = [];
  return ev;
}

function createRoom(creator, name, powerEvents = {}) {
  const roomId = `!room${++nextId}:${SERVER_NAME}`;
  rooms.set(roomId, { state: new Map(), members: new Map() });
  setState(roomId, creator, 'm.room.create', '', { room_version: '11' });
  setState(roomId, creator, 'm.room.power_levels', '', {
    users: { [creator]: 100 },
    users_default: 0,
    state_default: 50,
    events: { 'm.room.power_levels': 100, ...powerEvents },
  });
  if (name) setState(roomId, creator, 'm.room.name', '', { name });
  return roomId;
}

function level(roomId, userId) {
  const pl = rooms.get(roomId).state.get('m.room.power_levels|')?.content ?? {};
  return pl.users?.[userId] ?? pl.users_default ?? 0;
}

function required(roomId, type) {
  const pl = rooms.get(roomId).state.get('m.room.power_levels|')?.content ?? {};
  return pl.events?.[type] ?? pl.state_default ?? 50;
}

// --- seed data -------------------------------------------------------------
function rng(seed) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

let guids = [];
try {
  const raw = await (await fetch(SCHEDULE_URL)).json();
  for (const day of raw.schedule.conference.days) for (const events of Object.values(day.rooms)) for (const ev of events) guids.push(ev.guid);
} catch (e) {
  console.warn('Could not load the schedule; friends will have no picks.', e.message);
}

const friends = [
  ['alice', 'Alice'],
  ['bob', 'Bob Hacker'],
  ['carol', 'Carol'],
];
const crew = createRoom(uid('alice'), '40C3 crew', { [SELECTION]: 0 });
setState(crew, uid('alice'), CONFIG, '', { schedule_url: SCHEDULE_URL });
const flat = createRoom(uid('alice'), 'Flat share');
const random = rng(42);
const picks = new Map();
for (const [name, display] of friends) {
  rooms.get(crew).members.set(uid(name), display);
  rooms.get(flat).members.set(uid(name), display);
  const mine = guids.filter(() => random() < 0.12);
  picks.set(name, mine);
  setState(crew, uid(name), SELECTION, uid(name), { favorites: mine });
}

// Bob changes his mind every 15 seconds, so live updates are visible.
if (guids.length) {
  setInterval(() => {
    const mine = new Set(picks.get('bob'));
    const guid = guids[Math.floor(random() * guids.length)];
    if (!mine.delete(guid)) mine.add(guid);
    picks.set('bob', [...mine]);
    setState(crew, uid('bob'), SELECTION, uid('bob'), { favorites: [...mine] });
  }, 15_000).unref();
}

function welcome(userId, name) {
  for (const [roomId, room] of rooms) {
    if (room.members.has(userId)) continue;
    room.members.set(userId, name);
  }
  // Everyone who logs in is an admin of "Flat share", to try out enabling an existing room.
  const pl = rooms.get(flat).state.get('m.room.power_levels|').content;
  if (pl.users[userId] !== 100) setState(flat, uid('alice'), 'm.room.power_levels', '', { ...pl, users: { ...pl.users, [userId]: 100 } });
}

// Set SLIDING=0 to make the mock behave like a homeserver without sliding sync.
const SLIDING = process.env.SLIDING !== '0';
const SLIDING_PREFIX = '/_matrix/client/unstable/org.matrix.simplified_msc3575';

// --- http ------------------------------------------------------------------
function send(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  });
  res.end(JSON.stringify(body));
}

const fail = (res, status, errcode, error) => send(res, status, { errcode, error });
const publicEvent = ({ pos: _pos, ...ev }) => ev;

async function readBody(req) {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data ? JSON.parse(data) : {};
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') return send(res, 200, {});
    const url = new URL(req.url, `http://localhost:${PORT}`);
    if (url.pathname === '/_matrix/client/versions') {
      return send(res, 200, { versions: ['v1.11'], unstable_features: { 'org.matrix.simplified_msc3575': SLIDING } });
    }
    if (SLIDING && url.pathname === `${SLIDING_PREFIX}/sync` && req.method === 'POST') {
      const userId = tokens.get((req.headers.authorization ?? '').replace(/^Bearer /, ''));
      if (!userId) return fail(res, 401, 'M_UNKNOWN_TOKEN', 'Unknown access token');
      const list = (await readBody(req)).lists?.all ?? {};
      const [from, to] = list.ranges?.[0] ?? [0, 99];
      const mine = [...rooms].filter(([, room]) => room.members.has(userId));
      const out = {};
      for (const [roomId, room] of mine.slice(from, to + 1)) {
        const required = (list.required_state ?? []).map(([type, key]) => room.state.get(`${type}|${key}`)).filter(Boolean).map(publicEvent);
        out[roomId] = { name: room.state.get('m.room.name|')?.content.name, initial: true, required_state: required, timeline: [] };
      }
      return send(res, 200, { pos: String(pos), lists: { all: { count: mine.length } }, rooms: out, extensions: {} });
    }
    if (url.pathname.startsWith('/_matrix/client/v1/media/thumbnail/')) {
      // Authenticated media: one picture for Alice, so avatars can be tried out.
      if (!tokens.has((req.headers.authorization ?? '').replace(/^Bearer /, ''))) return fail(res, 401, 'M_MISSING_TOKEN', 'Missing access token');
      if (!url.pathname.endsWith(`/${SERVER_NAME}/alice`)) return fail(res, 404, 'M_NOT_FOUND', 'No such media');
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Access-Control-Allow-Origin': '*' });
      return res.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#e8590c"/><circle cx="32" cy="26" r="12" fill="#fff"/><rect x="12" y="42" width="40" height="22" rx="11" fill="#fff"/></svg>');
    }
    const path = url.pathname.replace(/^\/_matrix\/client\/(v3|r0)/, '');
    if (path === url.pathname) return fail(res, 404, 'M_NOT_FOUND', 'Not found');

    if (path === '/login' && req.method === 'GET') return send(res, 200, { flows: [{ type: 'm.login.password' }] });
    if (path === '/login' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.identifier?.user ?? '').replace(/^@/, '').split(':')[0].toLowerCase();
      if (body.type !== 'm.login.password' || !/^[a-z0-9._-]+$/.test(name) || body.password !== PASSWORD) {
        return fail(res, 403, 'M_FORBIDDEN', 'Invalid username or password');
      }
      const token = `mock_${name}_${++nextId}`;
      tokens.set(token, uid(name));
      welcome(uid(name), name);
      return send(res, 200, { user_id: uid(name), access_token: token, device_id: 'MOCK' });
    }

    const userId = tokens.get((req.headers.authorization ?? '').replace(/^Bearer /, ''));
    if (!userId) return fail(res, 401, 'M_UNKNOWN_TOKEN', 'Unknown access token');

    if (path === '/logout' && req.method === 'POST') return send(res, 200, {});

    if (path === '/sync' && req.method === 'GET') {
      const since = url.searchParams.has('since') ? Number(url.searchParams.get('since')) : undefined;
      const timeout = Math.min(Number(url.searchParams.get('timeout') ?? 0), 30_000);
      if (since !== undefined && since >= pos && timeout > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, timeout);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
          req.on('close', resolve);
        });
      }
      const only = JSON.parse(url.searchParams.get('filter') ?? '{}').room?.rooms;
      const join = {};
      for (const [roomId, room] of rooms) {
        if (!room.members.has(userId)) continue;
        if (only && !only.includes(roomId)) continue;
        const events = [...room.state.values()].filter((ev) => since === undefined || ev.pos > since).sort((a, b) => a.pos - b.pos).map(publicEvent);
        if (!events.length) continue;
        join[roomId] = since === undefined ? { state: { events }, timeline: { events: [] } } : { state: { events: [] }, timeline: { events } };
      }
      return send(res, 200, { next_batch: String(pos), rooms: { join } });
    }

    if (path === '/joined_rooms' && req.method === 'GET') {
      return send(res, 200, { joined_rooms: [...rooms].filter(([, room]) => room.members.has(userId)).map(([id]) => id) });
    }

    if (path === '/createRoom' && req.method === 'POST') {
      const body = await readBody(req);
      const roomId = createRoom(userId, body.name, body.power_level_content_override?.events);
      rooms.get(roomId).members.set(userId, userId.slice(1).split(':')[0]);
      for (const ev of body.initial_state ?? []) setState(roomId, userId, ev.type, ev.state_key ?? '', ev.content);
      return send(res, 200, { room_id: roomId });
    }

    let m = path.match(/^\/rooms\/([^/]+)\/joined_members$/);
    if (m && req.method === 'GET') {
      const room = rooms.get(decodeURIComponent(m[1]));
      if (!room?.members.has(userId)) return fail(res, 403, 'M_FORBIDDEN', 'Not in this room');
      const avatar = (id) => (id === uid('alice') ? `mxc://${SERVER_NAME}/alice` : undefined);
      return send(res, 200, { joined: Object.fromEntries([...room.members].map(([id, name]) => [id, { display_name: name, avatar_url: avatar(id) }])) });
    }

    m = path.match(/^\/rooms\/([^/]+)\/state$/);
    if (m && req.method === 'GET') {
      const room = rooms.get(decodeURIComponent(m[1]));
      if (!room?.members.has(userId)) return fail(res, 403, 'M_FORBIDDEN', 'Not in this room');
      return send(res, 200, [...room.state.values()].map(publicEvent));
    }

    m = path.match(/^\/rooms\/([^/]+)\/state\/([^/]+)\/?(.*)$/);
    if (m && req.method === 'GET') {
      const [roomId, type, stateKey] = m.slice(1).map(decodeURIComponent);
      const room = rooms.get(roomId);
      if (!room?.members.has(userId)) return fail(res, 403, 'M_FORBIDDEN', 'Not in this room');
      const ev = room.state.get(`${type}|${stateKey}`);
      return ev ? send(res, 200, ev.content) : fail(res, 404, 'M_NOT_FOUND', 'Event not found');
    }
    if (m && req.method === 'PUT') {
      const [roomId, type, stateKey] = m.slice(1).map(decodeURIComponent);
      const room = rooms.get(roomId);
      if (!room?.members.has(userId)) return fail(res, 403, 'M_FORBIDDEN', 'Not in this room');
      if (stateKey.startsWith('@') && stateKey !== userId) return fail(res, 403, 'M_FORBIDDEN', 'You can only set state under your own user id');
      if (level(roomId, userId) < required(roomId, type)) return fail(res, 403, 'M_FORBIDDEN', `You don't have permission to send ${type}`);
      const ev = setState(roomId, userId, type, stateKey, await readBody(req));
      return send(res, 200, { event_id: ev.event_id });
    }

    return fail(res, 404, 'M_UNRECOGNIZED', `Mock homeserver does not implement ${req.method} ${path}`);
  } catch (e) {
    return fail(res, 500, 'M_UNKNOWN', String(e));
  }
});

server.listen(PORT, () => console.log(`Mock homeserver on http://localhost:${PORT} (any username, password "${PASSWORD}"), ${guids.length} talks loaded`));
