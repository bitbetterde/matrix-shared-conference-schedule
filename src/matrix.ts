// Minimal Matrix client-server API client: login, a filtered /sync loop and state events.
// No E2EE is needed because selections are stored as (unencrypted) room state.

export const SELECTION_TYPE = 'de.bitbetter.conference_schedule.selection';
export const CONFIG_TYPE = 'de.bitbetter.conference_schedule.config';

const STATE_TYPES = [
  'm.room.create',
  'm.room.name',
  'm.room.canonical_alias',
  'm.room.power_levels',
  SELECTION_TYPE,
  CONFIG_TYPE,
];

const SYNC_FILTER = JSON.stringify({
  presence: { types: [] },
  account_data: { types: [] },
  room: {
    ephemeral: { types: [] },
    account_data: { types: [] },
    state: { types: STATE_TYPES },
    timeline: { types: STATE_TYPES, limit: 50 },
  },
});

export interface Session {
  baseUrl: string;
  accessToken: string;
  userId: string;
  deviceId?: string;
}

export interface Room {
  id: string;
  name?: string;
  alias?: string;
  heroes: string[];
  isSpace: boolean;
  creator?: string;
  roomVersion?: string;
  additionalCreators: string[];
  scheduleUrl?: string;
  selections: Map<string, string[]>;
  powerLevels?: any;
  members?: Map<string, string>; // user id -> display name
}

export class MatrixError extends Error {
  constructor(
    public status: number,
    public errcode: string | undefined,
    message: string,
  ) {
    super(message);
  }
}

const trimSlash = (s: string) => s.replace(/\/+$/, '');

/** Accepts a server name, a full user id or a base URL and returns the homeserver base URL. */
export async function discoverHomeserver(input: string): Promise<string> {
  input = input.trim();
  if (/^https?:\/\//.test(input)) return trimSlash(input);
  const server = input.startsWith('@') && input.includes(':') ? input.slice(input.indexOf(':') + 1) : input;
  try {
    const res = await fetch(`https://${server}/.well-known/matrix/client`);
    if (res.ok) {
      const base = (await res.json())?.['m.homeserver']?.base_url;
      if (typeof base === 'string' && base) return trimSlash(base);
    }
  } catch {
    // fall through to the server name itself
  }
  return `https://${server}`;
}

async function rawRequest(baseUrl: string, method: string, path: string, opts: { token?: string; body?: unknown; query?: Record<string, string>; signal?: AbortSignal } = {}) {
  const url = new URL(baseUrl + '/_matrix/client/v3' + path);
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new MatrixError(res.status, json.errcode, json.error ?? `HTTP ${res.status}`);
  return json;
}

export async function loginFlows(baseUrl: string): Promise<string[]> {
  const res = await rawRequest(baseUrl, 'GET', '/login');
  return (res.flows ?? []).map((f: any) => f.type);
}

async function finishLogin(baseUrl: string, body: Record<string, unknown>): Promise<Session> {
  const res = await rawRequest(baseUrl, 'POST', '/login', {
    body: { ...body, initial_device_display_name: 'Shared conference schedule' },
  });
  return { baseUrl, accessToken: res.access_token, userId: res.user_id, deviceId: res.device_id };
}

export function loginWithPassword(baseUrl: string, user: string, password: string): Promise<Session> {
  return finishLogin(baseUrl, { type: 'm.login.password', identifier: { type: 'm.id.user', user }, password });
}

export function loginWithToken(baseUrl: string, token: string): Promise<Session> {
  return finishLogin(baseUrl, { type: 'm.login.token', token });
}

export function ssoRedirectUrl(baseUrl: string, returnTo: string): string {
  return `${baseUrl}/_matrix/client/v3/login/sso/redirect?redirectUrl=${encodeURIComponent(returnTo)}`;
}

const normalise = (favorites: string[]) => JSON.stringify([...new Set(favorites)].sort());

export class MatrixClient {
  rooms = new Map<string, Room>();
  synced = false;
  error?: string;
  /** Called when our own selection changed somewhere else (another device or client). */
  onOwnSelection?: (roomId: string, favorites: string[]) => void;
  onLoggedOut?: () => void;

  private listeners = new Set<() => void>();
  private abort?: AbortController;
  private running = false;
  private lastPushed = new Map<string, string>();

  constructor(public session: Session) {}

  get userId() {
    return this.session.userId;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }

  private request(method: string, path: string, body?: unknown, query?: Record<string, string>, signal?: AbortSignal) {
    return rawRequest(this.session.baseUrl, method, path, { token: this.session.accessToken, body, query, signal });
  }

  start() {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  stop() {
    this.running = false;
    this.abort?.abort();
  }

  async logout() {
    this.stop();
    await this.request('POST', '/logout', {}).catch(() => undefined);
  }

  private async loop() {
    let since: string | undefined;
    while (this.running) {
      this.abort = new AbortController();
      try {
        const query: Record<string, string> = { filter: SYNC_FILTER, timeout: since ? '30000' : '0' };
        if (since) query.since = since;
        const res = await this.request('GET', '/sync', undefined, query, this.abort.signal);
        this.applySync(res);
        since = res.next_batch;
        this.synced = true;
        this.error = undefined;
        this.emit();
      } catch (e) {
        if (!this.running) return;
        if (e instanceof MatrixError && (e.status === 401 || e.errcode === 'M_UNKNOWN_TOKEN')) {
          this.running = false;
          this.onLoggedOut?.();
          return;
        }
        this.error = e instanceof Error ? e.message : String(e);
        this.emit();
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }

  private applySync(res: any) {
    for (const roomId of Object.keys(res.rooms?.leave ?? {})) this.rooms.delete(roomId);
    for (const [roomId, data] of Object.entries<any>(res.rooms?.join ?? {})) {
      let room = this.rooms.get(roomId);
      if (!room) {
        room = { id: roomId, heroes: [], isSpace: false, additionalCreators: [], selections: new Map() };
        this.rooms.set(roomId, room);
      }
      const heroes = data.summary?.['m.heroes'];
      if (Array.isArray(heroes)) room.heroes = heroes;
      for (const ev of [...(data.state?.events ?? []), ...(data.timeline?.events ?? [])]) this.applyEvent(room, ev);
    }
  }

  private applyEvent(room: Room, ev: any) {
    if (typeof ev.state_key !== 'string') return;
    const c = ev.content ?? {};
    switch (ev.type) {
      case 'm.room.create':
        room.creator = ev.sender;
        room.roomVersion = c.room_version ?? '1';
        room.isSpace = c.type === 'm.space';
        room.additionalCreators = Array.isArray(c.additional_creators) ? c.additional_creators : [];
        break;
      case 'm.room.name':
        room.name = c.name || undefined;
        break;
      case 'm.room.canonical_alias':
        room.alias = c.alias || undefined;
        break;
      case 'm.room.power_levels':
        room.powerLevels = c;
        break;
      case CONFIG_TYPE:
        if (ev.state_key === '') room.scheduleUrl = typeof c.schedule_url === 'string' ? c.schedule_url : undefined;
        break;
      case SELECTION_TYPE: {
        // Only trust selections that users wrote under their own id.
        if (ev.state_key !== ev.sender) break;
        const favorites: string[] = Array.isArray(c.favorites) ? c.favorites.filter((g: unknown) => typeof g === 'string') : [];
        room.selections.set(ev.state_key, favorites);
        if (ev.state_key === this.userId && normalise(favorites) !== this.lastPushed.get(room.id)) {
          this.onOwnSelection?.(room.id, favorites);
        }
        break;
      }
    }
  }

  roomLabel(room: Room): string {
    if (room.name) return room.name;
    if (room.alias) return room.alias;
    const others = room.heroes.filter((h) => h !== this.userId);
    if (others.length) return others.join(', ');
    return room.id;
  }

  private userLevel(room: Room): number {
    const me = this.userId;
    const v = Number(room.roomVersion);
    // From room version 12 on, creators have unlimited power and are not listed in power levels.
    if (!(v >= 1 && v <= 11) && (room.creator === me || room.additionalCreators.includes(me))) return Infinity;
    const pl = room.powerLevels;
    if (!pl) return room.creator === me ? 100 : 0;
    return pl.users?.[me] ?? pl.users_default ?? 0;
  }

  canSendSelection(room: Room): boolean {
    const pl = room.powerLevels;
    return this.userLevel(room) >= (pl?.events?.[SELECTION_TYPE] ?? pl?.state_default ?? 50);
  }

  /** Whether we may change power levels and write the config event. */
  canEnable(room: Room): boolean {
    const pl = room.powerLevels;
    if (!pl) return false;
    const state = pl.state_default ?? 50;
    return this.userLevel(room) >= Math.max(pl.events?.['m.room.power_levels'] ?? state, pl.events?.[CONFIG_TYPE] ?? state);
  }

  private putState(roomId: string, type: string, stateKey: string, content: unknown) {
    return this.request('PUT', `/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(type)}/${encodeURIComponent(stateKey)}`, content);
  }

  async putSelection(roomId: string, favorites: string[]) {
    const previous = this.lastPushed.get(roomId);
    this.lastPushed.set(roomId, normalise(favorites));
    try {
      await this.putState(roomId, SELECTION_TYPE, this.userId, { favorites });
      this.rooms.get(roomId)?.selections.set(this.userId, favorites);
    } catch (e) {
      if (previous === undefined) this.lastPushed.delete(roomId);
      else this.lastPushed.set(roomId, previous);
      throw e;
    }
  }

  /** Lets every member write their own selection and stores which schedule the room uses. */
  async enableRoom(room: Room, scheduleUrl: string) {
    const pl = room.powerLevels ?? {};
    if (pl.events?.[SELECTION_TYPE] !== 0) {
      await this.putState(room.id, 'm.room.power_levels', '', { ...pl, events: { ...(pl.events ?? {}), [SELECTION_TYPE]: 0 } });
    }
    await this.putState(room.id, CONFIG_TYPE, '', { schedule_url: scheduleUrl });
  }

  async createRoom(name: string, scheduleUrl: string): Promise<string> {
    const res = await this.request('POST', '/createRoom', {
      name,
      preset: 'private_chat',
      topic: 'Shared conference schedule picks',
      initial_state: [{ type: CONFIG_TYPE, state_key: '', content: { schedule_url: scheduleUrl } }],
      // Overriding `events` replaces the server defaults, so they are repeated here.
      power_level_content_override: {
        events: {
          'm.room.name': 50,
          'm.room.avatar': 50,
          'm.room.canonical_alias': 50,
          'm.room.power_levels': 100,
          'm.room.history_visibility': 100,
          'm.room.encryption': 100,
          'm.room.server_acl': 100,
          'm.room.tombstone': 100,
          [SELECTION_TYPE]: 0,
        },
      },
    });
    return res.room_id;
  }

  async loadMembers(roomId: string) {
    const res = await this.request('GET', `/rooms/${encodeURIComponent(roomId)}/joined_members`);
    const members = new Map<string, string>();
    for (const [userId, info] of Object.entries<any>(res.joined ?? {})) {
      members.set(userId, info?.display_name || userId.slice(1).split(':')[0]);
    }
    const room = this.rooms.get(roomId);
    if (room) room.members = members;
    this.emit();
  }
}
