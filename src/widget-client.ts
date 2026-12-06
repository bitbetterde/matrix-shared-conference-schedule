// Runs the app as a widget inside a Matrix client such as Element. There is no login: the host
// client reads and writes room state for us through the widget API, after the user approved it.

import {
  MatrixCapabilities,
  UnstableApiVersion,
  WidgetApi,
  WidgetApiToWidgetAction,
  type IRoomEvent,
} from 'matrix-widget-api';
import { CONFIG_TYPE, SELECTION_TYPE, type Room } from './matrix';
import { consumeEcho, normaliseSelection, parseFavorites, type ShareClient } from './share-client';

const RECEIVE_TYPES = [SELECTION_TYPE, CONFIG_TYPE, 'm.room.member'];
// How long to wait for the host to deliver the room state before giving up on it.
const INITIAL_STATE_TIMEOUT = 4000;

export interface WidgetParams {
  widgetId: string;
  userId: string | null;
  roomId: string;
  clientOrigin: string | null;
}

/** Element adds `widgetId` and `parentUrl`; the user and room id come from the URL template. */
export function widgetParams(): WidgetParams | null {
  const q = new URLSearchParams(location.search);
  const widgetId = q.get('widgetId');
  if (!widgetId) return null;
  let clientOrigin: string | null = null;
  try {
    clientOrigin = new URL(q.get('parentUrl') ?? '').origin;
  } catch {
    // unknown: the widget API then accepts the first client that talks to it
  }
  const userId = q.get('matrix_user_id');
  return {
    widgetId,
    userId: userId && userId.startsWith('@') ? userId : null,
    roomId: q.get('matrix_room_id') || '!widget',
    clientOrigin,
  };
}

export class WidgetClient implements ShareClient {
  rooms = new Map<string, Room>();
  synced = false;
  error?: string;
  onOwnSelection?: (roomId: string, favorites: string[]) => void;
  onLoggedOut?: () => void;

  readonly userId: string;
  readonly roomId: string;
  private readonly room: Room;
  private readonly api: WidgetApi;
  private listeners = new Set<() => void>();
  private started = false;
  private canSend = true;
  private sent: string[] = [];
  private newest = new Map<string, number>();
  private avatars = new Map<string, string | null>();
  private canDownload = false;

  constructor(params: WidgetParams) {
    this.userId = params.userId ?? '';
    this.roomId = params.roomId;
    this.room = { id: params.roomId, heroes: [], isSpace: false, additionalCreators: [], selections: new Map() };
    this.rooms.set(this.room.id, this.room);
    this.api = new WidgetApi(params.widgetId, params.clientOrigin);
    if (!this.userId) {
      this.error = 'The widget URL must contain matrix_user_id=$matrix_user_id so the widget knows who you are.';
    }
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }

  start() {
    if (this.started || !this.userId) return;
    this.started = true;
    const api = this.api;

    api.requestCapabilityToSendState(SELECTION_TYPE, this.userId);
    for (const type of RECEIVE_TYPES) api.requestCapabilityToReceiveState(type);
    api.requestCapability(MatrixCapabilities.MSC4039DownloadFile);

    // Newer clients push the room state and later changes with "update_state" …
    api.on(`action:${WidgetApiToWidgetAction.UpdateState}`, (ev: CustomEvent) => {
      ev.preventDefault();
      for (const event of ev.detail.data?.state ?? []) this.apply(event);
      api.transport.reply(ev.detail, {});
      this.markSynced();
    });
    // … older ones send each new event with "send_event".
    api.on(`action:${WidgetApiToWidgetAction.SendEvent}`, (ev: CustomEvent) => {
      ev.preventDefault();
      this.apply(ev.detail.data);
      api.transport.reply(ev.detail, {});
      this.emit();
    });

    api.on('ready', () => void this.onReady());
    api.start();
  }

  stop() {
    // The widget lives as long as its iframe; there is nothing to tear down.
  }

  private async onReady() {
    this.canDownload = this.api.hasCapability(MatrixCapabilities.MSC4039DownloadFile);
    if (!this.api.hasCapability(`org.matrix.msc2762.receive.state_event:${SELECTION_TYPE}`)) {
      this.error = 'This widget was not allowed to read picks in this room.';
      this.canSend = false;
      this.markSynced();
      return;
    }
    const versions: string[] = await this.api.getClientVersions().catch(() => []);
    if (versions.includes(UnstableApiVersion.MSC2762_UPDATE_STATE)) {
      // The state arrives by itself; do not wait forever if it does not.
      setTimeout(() => this.markSynced(), INITIAL_STATE_TIMEOUT);
      return;
    }
    for (const type of RECEIVE_TYPES) {
      const events = await this.api.readStateEvents(type, 1000).catch(() => [] as IRoomEvent[]);
      for (const event of events) this.apply(event);
    }
    this.markSynced();
  }

  private markSynced() {
    this.synced = true;
    this.emit();
  }

  private apply(ev: any) {
    if (!ev || typeof ev.state_key !== 'string' || typeof ev.type !== 'string') return;
    if (ev.room_id && this.roomId !== '!widget' && ev.room_id !== this.roomId) return;
    // Events can arrive through more than one channel; never let an older one win.
    const key = `${ev.type}|${ev.state_key}`;
    const ts = typeof ev.origin_server_ts === 'number' ? ev.origin_server_ts : 0;
    if (ts < (this.newest.get(key) ?? 0)) return;
    this.newest.set(key, ts);

    const c = ev.content ?? {};
    const room = this.room;
    switch (ev.type) {
      case CONFIG_TYPE:
        if (ev.state_key === '') room.scheduleUrl = typeof c.schedule_url === 'string' ? c.schedule_url : undefined;
        break;
      case 'm.room.member':
        // Stays undefined (= show everyone) if the client never tells us about members.
        room.members ??= new Map();
        if (c.membership === 'join') {
          room.members.set(ev.state_key, {
            name: c.displayname || ev.state_key.slice(1).split(':')[0],
            avatar: typeof c.avatar_url === 'string' ? c.avatar_url : undefined,
          });
        } else {
          room.members.delete(ev.state_key);
        }
        break;
      case SELECTION_TYPE: {
        if (ev.sender && ev.state_key !== ev.sender) break;
        const favorites = parseFavorites(c);
        room.selections.set(ev.state_key, favorites);
        if (ev.state_key === this.userId && !consumeEcho(this.sent, favorites)) this.onOwnSelection?.(room.id, favorites);
        break;
      }
    }
  }

  roomLabel(): string {
    return 'This room';
  }

  canSendSelection(): boolean {
    return this.canSend;
  }

  async putSelection(_roomId: string, favorites: string[]) {
    const marker = normaliseSelection(favorites);
    this.sent.push(marker);
    if (this.sent.length > 10) this.sent.shift();
    try {
      await this.api.sendStateEvent(SELECTION_TYPE, this.userId, { favorites });
      this.room.selections.set(this.userId, favorites);
    } catch (e) {
      const i = this.sent.lastIndexOf(marker);
      if (i >= 0) this.sent.splice(i, 1);
      throw new Error(
        `${e instanceof Error ? e.message : String(e)}. A room admin may need to set the room up for schedule sharing first.`,
      );
    }
  }

  async loadMembers() {
    // Members arrive as room state.
  }

  avatarSrc(mxc: string | undefined): string | undefined {
    if (!mxc || !this.canDownload) return undefined;
    const cached = this.avatars.get(mxc);
    if (cached === undefined) {
      this.avatars.set(mxc, null);
      this.api.downloadFile(mxc).then(
        ({ file }) => {
          if (!(file instanceof Blob)) return;
          this.avatars.set(mxc, URL.createObjectURL(file));
          this.emit();
        },
        () => undefined, // keep the initials
      );
    }
    return cached ?? undefined;
  }
}
