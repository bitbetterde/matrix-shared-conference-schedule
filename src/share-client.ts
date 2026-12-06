// What the UI needs from a Matrix connection, whether the app logs in itself (MatrixClient) or
// runs embedded in a Matrix client as a widget (WidgetClient).

import type { Room } from './matrix';

export interface ShareClient {
  readonly userId: string;
  readonly rooms: Map<string, Room>;
  /** True once the rooms' current state is known; picks must not be written before that. */
  readonly synced: boolean;
  readonly error?: string;
  onOwnSelection?: (roomId: string, favorites: string[]) => void;
  onLoggedOut?: () => void;

  subscribe(fn: () => void): () => void;
  start(): void;
  stop(): void;
  roomLabel(room: Room): string;
  canSendSelection(room: Room): boolean;
  putSelection(roomId: string, favorites: string[]): Promise<void>;
  loadMembers(roomId: string): Promise<void>;
  avatarSrc(mxc: string | undefined): string | undefined;
}

export const normaliseSelection = (favorites: string[]) => JSON.stringify([...new Set(favorites)].sort());

/**
 * Our own writes come back from the server, possibly several in a row. Returns true if the given
 * selection is one of those (and forgets it), false if it was written somewhere else.
 */
export function consumeEcho(sent: string[], favorites: string[]): boolean {
  const i = sent.indexOf(normaliseSelection(favorites));
  if (i < 0) return false;
  sent.splice(0, i + 1);
  return true;
}

export function parseFavorites(content: any): string[] {
  return Array.isArray(content?.favorites) ? content.favorites.filter((g: unknown) => typeof g === 'string') : [];
}
