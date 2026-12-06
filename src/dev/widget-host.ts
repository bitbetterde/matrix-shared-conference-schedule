// Development only: plays the role of Element for the widget, using the same host-side library
// (ClientWidgetApi) and the mock homeserver. Open http://localhost:5173/widget-host.html
// Query parameters: user (default "demo"), room (room name, default "40C3 crew").

import { ClientWidgetApi, Widget, WidgetDriver, type Capability, type IRoomEvent, type ISendEventDetails } from 'matrix-widget-api';

const HOMESERVER = 'http://localhost:8008';
const query = new URLSearchParams(location.search);
const logEl = document.getElementById('log')!;
const log = (text: string) => {
  logEl.textContent += text + '\n';
  logEl.scrollTop = logEl.scrollHeight;
};

let token = '';
async function hs(method: string, path: string, body?: unknown, params: Record<string, string> = {}) {
  const url = new URL(HOMESERVER + '/_matrix/client/v3' + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

const login = await hs('POST', '/login', {
  type: 'm.login.password',
  identifier: { type: 'm.id.user', user: query.get('user') ?? 'demo' },
  password: 'demo',
});
token = login.access_token;
const userId: string = login.user_id;

// Pick the room by name.
const wanted = query.get('room') ?? '40C3 crew';
let roomId = '';
for (const id of (await hs('GET', '/joined_rooms')).joined_rooms) {
  const name = await hs('GET', `/rooms/${encodeURIComponent(id)}/state/m.room.name/`).catch(() => null);
  if (name?.name === wanted) roomId = id;
}
if (!roomId) throw new Error(`No room named "${wanted}"`);
log(`Signed in as ${userId}, room "${wanted}" (${roomId})`);

const state = new Map<string, IRoomEvent>();
const remember = (ev: any): IRoomEvent => {
  const event = { unsigned: {}, ...ev, room_id: roomId } as IRoomEvent;
  state.set(`${event.type}|${event.state_key}`, event);
  return event;
};
for (const ev of await hs('GET', `/rooms/${encodeURIComponent(roomId)}/state`)) remember(ev);
// The mock keeps members outside of room state; turn them into member events like a real server has.
const members = (await hs('GET', `/rooms/${encodeURIComponent(roomId)}/joined_members`)).joined;
for (const [id, info] of Object.entries<any>(members)) {
  remember({
    type: 'm.room.member',
    state_key: id,
    sender: id,
    event_id: `$member${id}`,
    origin_server_ts: 0,
    content: { membership: 'join', displayname: info.display_name, avatar_url: info.avatar_url },
  });
}

class Driver extends WidgetDriver {
  async validateCapabilities(requested: Set<Capability>): Promise<Set<Capability>> {
    const denied = new Set((query.get('deny') ?? '').split(',').filter(Boolean));
    const allowed = new Set([...requested].filter((c) => ![...denied].some((d) => c.includes(d))));
    log(`Capabilities approved:\n  ${[...allowed].join('\n  ')}`);
    return allowed;
  }

  async sendEvent(eventType: string, content: unknown, stateKey: string | null = null): Promise<ISendEventDetails> {
    if (stateKey === null) throw new Error('Only state events are supported here');
    const res = await hs('PUT', `/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(eventType)}/${encodeURIComponent(stateKey)}`, content);
    log(`Widget sent ${eventType} (${JSON.stringify(content).length} bytes)`);
    return { roomId, eventId: res.event_id };
  }

  async readRoomState(_roomId: string, eventType: string, stateKey: string | undefined): Promise<IRoomEvent[]> {
    return [...state.values()].filter((ev) => ev.type === eventType && (stateKey === undefined || ev.state_key === stateKey));
  }

  async readRoomTimeline(): Promise<IRoomEvent[]> {
    return [];
  }

  async downloadFile(contentUri: string): Promise<{ file: Blob }> {
    const [, server, media] = /^mxc:\/\/([^/]+)\/(.+)$/.exec(contentUri) ?? [];
    const res = await fetch(`${HOMESERVER}/_matrix/client/v1/media/thumbnail/${server}/${media}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error('No such media');
    return { file: await res.blob() };
  }

  getKnownRooms(): string[] {
    return [roomId];
  }
}

const iframe = document.getElementById('widget') as HTMLIFrameElement;
const widgetUrl = new URL('/', location.href);
widgetUrl.searchParams.set('widgetId', 'dev');
widgetUrl.searchParams.set('parentUrl', location.href);
if (!query.has('nouser')) widgetUrl.searchParams.set('matrix_user_id', userId);
widgetUrl.searchParams.set('matrix_room_id', roomId);

const widget = new Widget({ id: 'dev', creatorUserId: userId, type: 'm.custom', url: widgetUrl.href });
iframe.src = widgetUrl.href;
const api = new ClientWidgetApi(widget, iframe, new Driver());
api.setViewedRoomId(roomId);
api.on('ready', () => log('Widget is ready'));

// Feed live changes from the mock homeserver to the widget.
let since: string = (await hs('GET', '/sync')).next_batch;
for (;;) {
  try {
    const res = await hs('GET', '/sync', undefined, { since, timeout: '30000' });
    since = res.next_batch;
    for (const ev of res.rooms?.join?.[roomId]?.timeline?.events ?? []) {
      const event = remember(ev);
      await api.feedStateUpdate(event);
      await api.feedEvent(event, roomId);
    }
  } catch (e) {
    log(`Sync failed: ${e}`);
    await new Promise((r) => setTimeout(r, 3000));
  }
}
