// Minimal Matrix client-server API client: login, a filtered /sync loop and state events.
// No E2EE is needed because selections are stored as (unencrypted) room state.

import { consumeEcho, normaliseSelection, parseFavorites, type ShareClient } from './share-client';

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

// Syncing a whole account can take minutes, so the sync is limited to the rooms that share picks.
const syncFilter = (roomIds: string[]) =>
  JSON.stringify({
    presence: { types: [] },
    account_data: { types: [] },
    room: {
      rooms: roomIds,
      ephemeral: { types: [] },
      account_data: { types: [] },
      state: { types: STATE_TYPES },
      timeline: { types: STATE_TYPES, limit: 50 },
    },
  });

const REQUEST_TIMEOUT = 20_000;
const SYNC_TIMEOUT = 30_000;
const DISCOVERY_CONCURRENCY = 8;
// Simplified sliding sync (MSC4186), as implemented by Synapse. Only used to list rooms quickly.
const SLIDING_FEATURE = 'org.matrix.simplified_msc3575';
const SLIDING_PAGE = 200;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
  members?: Map<string, Member>;
}

export interface Member {
  name: string;
  avatar?: string; // mxc:// URI
}

export class MatrixError extends Error {
  retryAfterMs?: number;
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

async function rawRequest(
  baseUrl: string,
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; query?: Record<string, string>; signal?: AbortSignal; timeout?: number; prefix?: string } = {},
) {
  const timeout = AbortSignal.timeout(opts.timeout ?? REQUEST_TIMEOUT);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const url = new URL(baseUrl + (opts.prefix ?? '/_matrix/client/v3') + path);
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(url, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined, signal });
  } catch (e) {
    if (timeout.aborted && !opts.signal?.aborted) throw new Error('The homeserver did not answer in time.');
    throw e;
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new MatrixError(res.status, json.errcode, json.error ?? `HTTP ${res.status}`);
    err.retryAfterMs = json.retry_after_ms;
    throw err;
  }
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

const WIDGET_TYPE = 'im.vector.modular.widgets';
const WIDGET_ID = 'conference_schedule';

export class MatrixClient implements ShareClient {
  /** Rooms that are set up for sharing picks. Only these are synced. */
  rooms = new Map<string, Room>();
  synced = false;
  error?: string;
  /** Progress of looking through the joined rooms for ones that share picks. */
  discovery: { done: number; total: number } | null = null;
  /** Named rooms that are not set up yet; filled by loadOtherRooms(). */
  otherRooms: { id: string; name: string }[] | null = null;
  otherRoomsProgress: { done: number; total: number } | null = null;
  /** Called when our own selection changed somewhere else (another device or client). */
  onOwnSelection?: (roomId: string, favorites: string[]) => void;
  onLoggedOut?: () => void;

  private listeners = new Set<() => void>();
  private abort?: AbortController;
  private running = false;
  private generation = 0;
  private joined: string[] = [];
  /** Selections we sent per room that have not come back through sync yet. */
  private pushed = new Map<string, string[]>();
  private avatars = new Map<string, string | null>();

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

  private async request(method: string, path: string, body?: unknown, query?: Record<string, string>, signal?: AbortSignal, timeout?: number): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await rawRequest(this.session.baseUrl, method, path, { token: this.session.accessToken, body, query, signal, timeout });
      } catch (e) {
        if (e instanceof MatrixError && e.status === 429 && attempt < 5) await sleep(Math.min(e.retryAfterMs ?? 2000, 15_000));
        else throw e;
      }
    }
  }

  private getState(roomId: string, type: string): Promise<any | null> {
    return this.request('GET', `/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(type)}/`).catch((e) => {
      if (e instanceof MatrixError && (e.status === 404 || e.status === 403)) return null;
      throw e;
    });
  }

  private get cacheKey() {
    return `sharingRooms:${this.userId}`;
  }

  start() {
    if (this.running) return;
    this.running = true;
    try {
      const cached = JSON.parse(localStorage.getItem(this.cacheKey) ?? 'null');
      if (Array.isArray(cached)) this.startSync(cached);
    } catch {
      // no usable cache
    }
    void this.discover();
  }

  /** Runs `fn` for every item with a few requests in flight at a time. */
  private async forEachRoom(ids: string[], progress: { done: number; total: number }, fn: (id: string) => Promise<void>) {
    let next = 0;
    const worker = async () => {
      while (this.running && next < ids.length) {
        const id = ids[next++];
        await fn(id).catch(() => undefined);
        progress.done++;
        this.emit();
      }
    };
    await Promise.all(Array.from({ length: DISCOVERY_CONCURRENCY }, worker));
  }

  /** Finds the joined rooms that carry the schedule config event. */
  async discover() {
    if (this.discovery) return;
    const progress = (this.discovery = { done: 0, total: 0 });
    this.emit();
    try {
      let found = await this.discoverWithSlidingSync(progress).catch((e) => {
        if (e instanceof MatrixError && e.status === 401) throw e;
        return null; // not supported or failed: use the slower way below
      });
      if (!found) {
        progress.done = 0;
        this.joined = (await this.request('GET', '/joined_rooms')).joined_rooms ?? [];
        progress.total = this.joined.length;
        const viaState: string[] = [];
        await this.forEachRoom(this.joined, progress, async (id) => {
          if (await this.getState(id, CONFIG_TYPE)) viaState.push(id);
        });
        found = viaState;
      }
      if (!this.running) return;
      this.error = undefined;
      this.setSharingRooms(found.sort());
    } catch (e) {
      if (this.handleAuthError(e)) return;
      this.error = e instanceof Error ? e.message : String(e);
    } finally {
      this.discovery = null;
      this.emit();
    }
  }

  /**
   * Lists all joined rooms in a few requests, including their names and whether they share picks.
   * Returns null when the homeserver does not offer sliding sync.
   */
  private async discoverWithSlidingSync(progress: { done: number; total: number }): Promise<string[] | null> {
    const { baseUrl, accessToken } = this.session;
    const versions = await rawRequest(baseUrl, 'GET', '/versions', { prefix: '/_matrix/client', token: accessToken });
    if (!versions?.unstable_features?.[SLIDING_FEATURE]) return null;

    const joined: string[] = [];
    const found: string[] = [];
    const others: { id: string; name: string }[] = [];
    let count = Infinity;
    for (let start = 0; start < count && this.running; start += SLIDING_PAGE) {
      const res = await rawRequest(baseUrl, 'POST', '/sync', {
        prefix: `/_matrix/client/unstable/${SLIDING_FEATURE}`,
        token: accessToken,
        query: { timeout: '0' },
        timeout: 60_000,
        body: {
          lists: {
            all: {
              ranges: [[start, start + SLIDING_PAGE - 1]],
              required_state: [
                [CONFIG_TYPE, ''],
                ['m.room.create', ''],
              ],
              timeline_limit: 0,
            },
          },
        },
      });
      count = res.lists?.all?.count ?? 0;
      const page = Object.entries<any>(res.rooms ?? {});
      if (!page.length) break;
      for (const [id, room] of page) {
        if (room.invite_state) continue;
        joined.push(id);
        const state: any[] = room.required_state ?? [];
        if (state.some((ev) => ev.type === CONFIG_TYPE && typeof ev.content?.schedule_url === 'string')) found.push(id);
        else if (room.name && !state.some((ev) => ev.type === 'm.room.create' && ev.content?.type === 'm.space')) others.push({ id, name: room.name });
      }
      progress.total = count;
      progress.done = Math.min(start + SLIDING_PAGE, count);
      this.emit();
    }
    this.joined = joined;
    this.otherRooms = others.sort((a, b) => a.name.localeCompare(b.name));
    return found;
  }

  private setSharingRooms(ids: string[]) {
    localStorage.setItem(this.cacheKey, JSON.stringify(ids));
    const current = [...this.syncedIds].sort();
    if (this.synced && current.length === ids.length && current.every((id, i) => id === ids[i])) return;
    this.startSync(ids);
  }

  private syncedIds: string[] = [];

  private startSync(ids: string[]) {
    this.generation++;
    this.abort?.abort();
    this.syncedIds = ids;
    for (const id of [...this.rooms.keys()]) if (!ids.includes(id)) this.rooms.delete(id);
    if (!ids.length) {
      this.synced = true;
      this.emit();
      return;
    }
    this.synced = false;
    void this.loop(this.generation, ids);
  }

  private handleAuthError(e: unknown): boolean {
    if (!(e instanceof MatrixError) || !(e.status === 401 || e.errcode === 'M_UNKNOWN_TOKEN')) return false;
    this.running = false;
    this.onLoggedOut?.();
    return true;
  }

  stop() {
    this.running = false;
    this.abort?.abort();
  }

  async logout() {
    this.stop();
    await this.request('POST', '/logout', {}).catch(() => undefined);
  }

  private async loop(generation: number, ids: string[]) {
    const filter = syncFilter(ids);
    const active = () => this.running && generation === this.generation;
    let since: string | undefined;
    while (active()) {
      const abort = (this.abort = new AbortController());
      try {
        const query: Record<string, string> = { filter, timeout: since ? String(SYNC_TIMEOUT) : '0' };
        if (since) query.since = since;
        const res = await this.request('GET', '/sync', undefined, query, abort.signal, SYNC_TIMEOUT + 60_000);
        if (!active()) return;
        this.applySync(res);
        since = res.next_batch;
        this.synced = true;
        this.error = undefined;
        this.emit();
      } catch (e) {
        if (!active() || this.handleAuthError(e)) return;
        this.error = e instanceof Error ? e.message : String(e);
        this.emit();
        await sleep(3000);
      }
    }
  }

  private applySync(res: any) {
    for (const roomId of Object.keys(res.rooms?.leave ?? {})) this.rooms.delete(roomId);
    for (const [roomId, data] of Object.entries<any>(res.rooms?.join ?? {})) {
      if (!this.syncedIds.includes(roomId)) continue;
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
        const favorites = parseFavorites(c);
        room.selections.set(ev.state_key, favorites);
        if (ev.state_key === this.userId) {
          // Our own writes come back through sync, possibly several in a row; only a selection
          // we did not send ourselves is a change from another device.
          if (!consumeEcho(this.pushed.get(room.id) ?? [], favorites)) this.onOwnSelection?.(room.id, favorites);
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
    const sent = this.pushed.get(roomId) ?? [];
    this.pushed.set(roomId, sent);
    const marker = normaliseSelection(favorites);
    sent.push(marker);
    if (sent.length > 10) sent.shift();
    try {
      await this.putState(roomId, SELECTION_TYPE, this.userId, { favorites });
      this.rooms.get(roomId)?.selections.set(this.userId, favorites);
    } catch (e) {
      const i = sent.lastIndexOf(marker);
      if (i >= 0) sent.splice(i, 1);
      throw e;
    }
  }

  /** Loads the names of joined rooms that are not set up yet, for the "use an existing room" list. */
  async loadOtherRooms() {
    if (this.otherRoomsProgress) return;
    const ids = this.joined.filter((id) => !this.syncedIds.includes(id));
    const progress = (this.otherRoomsProgress = { done: 0, total: ids.length });
    const found: { id: string; name: string }[] = [];
    this.emit();
    try {
      await this.forEachRoom(ids, progress, async (id) => {
        // Rooms without a name are mostly direct chats, which are left out.
        const name = (await this.getState(id, 'm.room.name'))?.name;
        if (name) found.push({ id, name });
      });
      this.otherRooms = found.sort((a, b) => a.name.localeCompare(b.name));
    } finally {
      this.otherRoomsProgress = null;
      this.emit();
    }
  }

  /** Lets every member write their own selection and stores which schedule the room uses. */
  async enableRoom(roomId: string, scheduleUrl: string) {
    const [create, pl] = await Promise.all([this.getState(roomId, 'm.room.create'), this.getState(roomId, 'm.room.power_levels')]);
    const room: Room = {
      id: roomId,
      heroes: [],
      isSpace: create?.type === 'm.space',
      roomVersion: create?.room_version ?? '1',
      additionalCreators: Array.isArray(create?.additional_creators) ? create.additional_creators : [],
      selections: new Map(),
      powerLevels: pl ?? undefined,
    };
    if (!this.canEnable(room)) throw new Error('You need to be an admin of this room to set it up.');
    if (pl.events?.[SELECTION_TYPE] !== 0) {
      await this.putState(roomId, 'm.room.power_levels', '', { ...pl, events: { ...(pl.events ?? {}), [SELECTION_TYPE]: 0 } });
    }
    await this.putState(roomId, CONFIG_TYPE, '', { schedule_url: scheduleUrl });
    this.addSharingRoom(roomId);
  }

  /**
   * Adds the app as a widget to the room, so members can open it inside Element.
   * `appUrl` is where the app is hosted; Element fills in the `$…` placeholders.
   */
  async addWidget(roomId: string, appUrl: string) {
    await this.putState(roomId, WIDGET_TYPE, WIDGET_ID, {
      id: WIDGET_ID,
      type: 'm.custom',
      name: 'Conference schedule',
      url: `${appUrl}?matrix_user_id=$matrix_user_id&matrix_room_id=$matrix_room_id`,
      creatorUserId: this.userId,
      data: {},
    });
  }

  private addSharingRoom(roomId: string) {
    if (!this.joined.includes(roomId)) this.joined.push(roomId);
    this.otherRooms = this.otherRooms?.filter((r) => r.id !== roomId) ?? null;
    if (!this.syncedIds.includes(roomId)) this.setSharingRooms([...this.syncedIds, roomId].sort());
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
    this.addSharingRoom(res.room_id);
    return res.room_id;
  }

  /**
   * Returns a displayable URL for an mxc:// avatar once it has been downloaded, undefined until
   * then. Media needs the access token, so it cannot be used as an <img> source directly.
   */
  avatarSrc(mxc: string | undefined): string | undefined {
    if (!mxc) return undefined;
    const cached = this.avatars.get(mxc);
    if (cached === undefined) {
      this.avatars.set(mxc, null);
      void this.fetchAvatar(mxc);
    }
    return cached ?? undefined;
  }

  private async fetchAvatar(mxc: string) {
    const m = /^mxc:\/\/([^/]+)\/([^/?#]+)$/.exec(mxc);
    if (!m) return;
    const path = `/thumbnail/${encodeURIComponent(m[1])}/${encodeURIComponent(m[2])}?width=64&height=64&method=crop`;
    // Authenticated media first, then the older unauthenticated endpoint for servers without it.
    const attempts: [string, HeadersInit][] = [
      ['/_matrix/client/v1/media', { Authorization: `Bearer ${this.session.accessToken}` }],
      ['/_matrix/media/v3', {}],
    ];
    for (const [prefix, headers] of attempts) {
      try {
        const res = await fetch(this.session.baseUrl + prefix + path, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT) });
        if (!res.ok) continue;
        this.avatars.set(mxc, URL.createObjectURL(await res.blob()));
        this.emit();
        return;
      } catch {
        // try the next endpoint; without an image the initials are shown
      }
    }
  }

  async loadMembers(roomId: string) {
    const res = await this.request('GET', `/rooms/${encodeURIComponent(roomId)}/joined_members`);
    const members = new Map<string, Member>();
    for (const [userId, info] of Object.entries<any>(res.joined ?? {})) {
      members.set(userId, {
        name: info?.display_name || userId.slice(1).split(':')[0],
        avatar: typeof info?.avatar_url === 'string' ? info.avatar_url : undefined,
      });
    }
    const room = this.rooms.get(roomId);
    if (room) room.members = members;
    this.emit();
  }
}
