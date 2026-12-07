import { useEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import { Avatar, DayGrid, FriendChips, durationLabel, timeFormatter, type Filter, type Friend } from './grid';
import { MatrixClient, loginWithToken, type Session } from './matrix';
import type { ShareClient } from './share-client';
import { WidgetClient, widgetParams } from './widget-client';
import { MatrixPanel, SSO_PENDING_KEY } from './matrix-panel';
import { DEFAULT_SCHEDULE_URL, allowedScheduleUrl, cachedSchedule, fetchSchedule, type Schedule, type Talk } from './schedule';

const SESSION_KEY = 'matrixSession';
const favKey = (acronym: string) => `favs:${acronym}`;
// Which Matrix account the locally stored picks were last shared as ('' or missing: none yet).
const ownerKey = (acronym: string) => `favsOwner:${acronym}`;

function loadSession(): Session | null {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null');
  } catch {
    return null;
  }
}

function loadFavs(acronym: string): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(favKey(acronym)) ?? '[]'));
  } catch {
    return new Set();
  }
}

function pickDay(schedule: Schedule): number {
  const now = Date.now();
  const i = schedule.days.findIndex((d) => d.talks.length && now >= d.talks[0].start && now <= d.talks[d.talks.length - 1].end);
  return i >= 0 ? i : 0;
}

// Set when the app runs embedded in a Matrix client; created once, outside of rendering.
const widgetInfo = widgetParams();
const widgetClient = widgetInfo ? new WidgetClient(widgetInfo) : null;
// The host starts talking to the widget as soon as the iframe has loaded, so listen right away.
widgetClient?.start();

function initialScheduleUrl(): string {
  const fromUrl = new URLSearchParams(location.search).get('schedule');
  return fromUrl && allowedScheduleUrl(fromUrl) ? fromUrl : DEFAULT_SCHEDULE_URL;
}

export function App() {
  const [scheduleUrl, setScheduleUrl] = useState(initialScheduleUrl);
  const [schedule, setSchedule] = useState<Schedule | null>(null);
  const [loadError, setLoadError] = useState('');
  const [dayIndex, setDayIndex] = useState(0);
  const [filter, setFilter] = useState<Filter>('all');
  // When set, only this friend's picks are highlighted (overrides the filter tabs).
  const [onlyFriend, setOnlyFriend] = useState<string | null>(null);
  const [openTalk, setOpenTalk] = useState<Talk | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [syncError, setSyncError] = useState('');

  const [session, setSession] = useState<Session | null>(() => (widgetClient ? null : loadSession()));
  const matrixClient = useMemo(() => (session ? new MatrixClient(session) : null), [session]);
  const client: ShareClient | null = widgetClient ?? matrixClient;
  const [activeRoomId, setActiveRoomId] = useState<string | null>(widgetClient ? widgetClient.roomId : localStorage.getItem('activeRoom'));
  const [, rerender] = useReducer((n: number) => n + 1, 0);

  const [favs, setFavs] = useState<Set<string>>(new Set());
  const favsRef = useRef(favs);
  const mergedFor = useRef('');
  const pushTimer = useRef<number>();

  const room = client && activeRoomId ? client.rooms.get(activeRoomId) : undefined;
  const scheduleReady = schedule && schedule.sourceUrl === scheduleUrl ? schedule : null;

  // --- schedule -----------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    const cached = cachedSchedule(scheduleUrl);
    setSchedule(cached);
    setLoadError('');
    fetchSchedule(scheduleUrl)
      .then((s) => !cancelled && setSchedule(s))
      .catch((e) => !cancelled && setLoadError(cached ? 'Showing the saved copy; the schedule could not be refreshed.' : String(e.message ?? e)));
    return () => {
      cancelled = true;
    };
  }, [scheduleUrl]);

  const acronym = scheduleReady?.acronym;
  useEffect(() => {
    if (!scheduleReady) return;
    const stored = loadFavs(scheduleReady.acronym);
    favsRef.current = stored;
    setFavs(stored);
    setDayIndex(pickDay(scheduleReady));
    mergedFor.current = '';
  }, [acronym]);

  // --- matrix session -----------------------------------------------------
  const login = (s: Session) => {
    localStorage.setItem(SESSION_KEY, JSON.stringify(s));
    setSession(s);
  };
  const forgetSession = () => {
    localStorage.removeItem(SESSION_KEY);
    setSession(null);
  };

  useEffect(() => {
    // Returning from a single sign-on redirect.
    const params = new URLSearchParams(location.search);
    const token = params.get('loginToken');
    const baseUrl = sessionStorage.getItem(SSO_PENDING_KEY);
    if (!token || !baseUrl) return;
    sessionStorage.removeItem(SSO_PENDING_KEY);
    history.replaceState(null, '', location.pathname);
    loginWithToken(baseUrl, token).then(login, (e) => setSyncError(`Sign-in failed: ${e.message}`));
  }, []);

  useEffect(() => {
    if (!client) return;
    const unsubscribe = client.subscribe(() => rerender(0));
    client.onLoggedOut = forgetSession;
    client.start();
    return () => {
      unsubscribe();
      client.stop();
    };
  }, [client]);

  const selectRoom = (roomId: string | null) => {
    if (roomId) localStorage.setItem('activeRoom', roomId);
    else localStorage.removeItem('activeRoom');
    mergedFor.current = '';
    setActiveRoomId(roomId);
  };

  // --- picks --------------------------------------------------------------
  const updateFavs = (next: Set<string>, push: boolean) => {
    favsRef.current = next;
    setFavs(next);
    if (scheduleReady) localStorage.setItem(favKey(scheduleReady.acronym), JSON.stringify([...next]));
    if (!push || !client || !room || !client.canSendSelection(room)) return;
    const roomId = room.id;
    clearTimeout(pushTimer.current);
    pushTimer.current = window.setTimeout(() => {
      client.putSelection(roomId, [...favsRef.current]).then(
        () => setSyncError(''),
        (e) => setSyncError(`Could not share picks: ${e.message}`),
      );
    }, 400);
  };

  const toggle = (guid: string) => {
    const next = new Set(favsRef.current);
    if (!next.delete(guid)) next.add(guid);
    updateFavs(next, true);
  };

  // The room decides which schedule is shown.
  useEffect(() => {
    if (room?.scheduleUrl && room.scheduleUrl !== scheduleUrl && allowedScheduleUrl(room.scheduleUrl)) setScheduleUrl(room.scheduleUrl);
  }, [room?.scheduleUrl]);

  // First contact with a room: combine local and shared picks, then keep following the room.
  useEffect(() => {
    if (!client || !client.synced || !room || !scheduleReady) return;
    if (room.scheduleUrl && room.scheduleUrl !== scheduleUrl) return;
    const key = `${room.id}|${scheduleReady.acronym}`;
    if (mergedFor.current === key) return;
    mergedFor.current = key;
    client.loadMembers(room.id).catch(() => undefined);
    const remote = room.selections.get(client.userId) ?? [];
    // Picks left in this browser by a different account must not leak into this one.
    const owner = localStorage.getItem(ownerKey(scheduleReady.acronym));
    const local = owner && owner !== client.userId ? [] : [...favsRef.current];
    localStorage.setItem(ownerKey(scheduleReady.acronym), client.userId);
    const merged = new Set([...local, ...remote]);
    updateFavs(merged, merged.size !== new Set(remote).size);
  });

  useEffect(() => {
    if (!client) return;
    client.onOwnSelection = (roomId, favorites) => {
      if (roomId === activeRoomId && mergedFor.current) updateFavs(new Set(favorites), false);
    };
  });

  // --- friends ------------------------------------------------------------
  const friends: (Friend & { count: number })[] = [];
  const friendPicks = new Map<string, Friend[]>();
  if (client && room && scheduleReady) {
    const known = new Set(scheduleReady.days.flatMap((d) => d.talks.map((t) => t.guid)));
    for (const [userId, picks] of room.selections) {
      if (userId === client.userId) continue;
      if (room.members && !room.members.has(userId)) continue; // left the room
      const member = room.members?.get(userId);
      const friend: Friend = { userId, name: member?.name ?? userId.slice(1).split(':')[0], avatar: client.avatarSrc(member?.avatar) };
      let count = 0;
      for (const guid of new Set(picks)) {
        if (!known.has(guid)) continue;
        count++;
        const list = friendPicks.get(guid) ?? [];
        list.push(friend);
        friendPicks.set(guid, list);
      }
      friends.push({ ...friend, count });
    }
    friends.sort((a, b) => a.name.localeCompare(b.name));
  }

  const shownFriend = onlyFriend && friends.some((f) => f.userId === onlyFriend) ? onlyFriend : null;

  // --- render -------------------------------------------------------------
  const day = scheduleReady?.days[dayIndex];
  const connection = !client ? 'Connect to Matrix' : room ? client.roomLabel(room) : activeRoomId && !client.synced ? 'Connecting…' : 'Choose a room';

  return (
    <>
      <header class="top">
        <div class="title">
          <h1>{scheduleReady?.title ?? 'Shared conference schedule'}</h1>
          {!widgetClient && (
            <button class={`connection${room ? ' on' : ''}`} onClick={() => setPanelOpen(true)}>
              <span class="dot" />
              {connection}
            </button>
          )}
        </div>
        {scheduleReady && (
          <nav class="bar">
            <div class="tabs" role="tablist" aria-label="Day">
              {scheduleReady.days.map((d, i) => (
                <button role="tab" aria-selected={i === dayIndex} onClick={() => setDayIndex(i)} key={d.date}>
                  {new Date(`${d.date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })}
                </button>
              ))}
            </div>
            <div class="tabs" role="tablist" aria-label="Filter">
              {(
                [
                  ['all', 'All'],
                  ['mine', `My picks (${favs.size})`],
                  ['friends', "Friends' picks"],
                ] as [Filter, string][]
              ).map(([value, label]) => (
                <button
                  role="tab"
                  aria-selected={!shownFriend && filter === value}
                  disabled={value === 'friends' && !room}
                  onClick={() => {
                    setFilter(value);
                    setOnlyFriend(null);
                  }}
                  key={value}
                >
                  {label}
                </button>
              ))}
            </div>
          </nav>
        )}
        {friends.length > 0 && (
          <div class="legend">
            {friends.map((f) => (
              <button
                class="legend-item"
                aria-pressed={shownFriend === f.userId}
                title={shownFriend === f.userId ? 'Show everything again' : `Show only ${f.name}'s picks`}
                onClick={() => setOnlyFriend(shownFriend === f.userId ? null : f.userId)}
                key={f.userId}
              >
                <Avatar friend={f} />
                {f.name} <small>{f.count}</small>
              </button>
            ))}
          </div>
        )}
        {room && client && !client.canSendSelection(room) && <p class="notice">You can see picks in this room, but its permissions do not let you share yours.</p>}
        {(syncError || loadError || widgetClient?.error) && <p class="notice error">{syncError || loadError || widgetClient?.error}</p>}
      </header>

      <main>
        {!scheduleReady && !loadError && <p class="empty">Loading schedule…</p>}
        {scheduleReady && day && (
          <DayGrid schedule={scheduleReady} day={day} favs={favs} friendPicks={friendPicks} filter={filter} onlyFriend={shownFriend} onToggle={toggle} onOpen={setOpenTalk} />
        )}
      </main>

      {openTalk && scheduleReady && (
        <TalkDialog
          talk={openTalk}
          schedule={scheduleReady}
          mine={favs.has(openTalk.guid)}
          friends={friendPicks.get(openTalk.guid) ?? []}
          onToggle={() => toggle(openTalk.guid)}
          onClose={() => setOpenTalk(null)}
        />
      )}

      {panelOpen && (
        <MatrixPanel
          client={matrixClient}
          activeRoomId={activeRoomId}
          scheduleUrl={scheduleUrl}
          onLogin={login}
          onLogout={() => {
            void matrixClient?.logout();
            forgetSession();
          }}
          onSelectRoom={selectRoom}
          onClose={() => setPanelOpen(false)}
        />
      )}
    </>
  );
}

function TalkDialog(props: { talk: Talk; schedule: Schedule; mine: boolean; friends: Friend[]; onToggle: () => void; onClose: () => void }) {
  const { talk, schedule, mine, friends } = props;
  const fmt = timeFormatter(schedule.timeZone);
  return (
    <div class="backdrop" onClick={props.onClose}>
      <div class="dialog" role="dialog" aria-label={talk.title} onClick={(e) => e.stopPropagation()}>
        <button class="close" aria-label="Close" onClick={props.onClose}>
          ×
        </button>
        <p class="meta">
          {fmt(talk.start)}–{fmt(talk.end)} ({durationLabel(talk)}) · {talk.room}
          {talk.language && ` · ${talk.language}`}
        </p>
        <h2>{talk.title}</h2>
        {talk.subtitle && <p class="subtitle">{talk.subtitle}</p>}
        {talk.persons.length > 0 && <p class="persons">{talk.persons.join(', ')}</p>}
        {talk.track && (
          <p class="track" style={{ '--track': schedule.trackColors[talk.track] ?? '#888' }}>
            {talk.track}
            {talk.type && ` · ${talk.type}`}
          </p>
        )}
        {talk.abstract && <p class="abstract">{talk.abstract}</p>}
        {friends.length > 0 && (
          <div class="going">
            <FriendChips friends={friends} max={12} />
            <span>{friends.map((f) => f.name).join(', ')}</span>
          </div>
        )}
        <div class="actions">
          <button class="primary" onClick={props.onToggle}>
            {mine ? '★ In my picks' : '☆ Add to my picks'}
          </button>
          {talk.url && (
            <a href={talk.url} target="_blank" rel="noreferrer">
              Open event page
            </a>
          )}
        </div>
      </div>
    </div>
  );
}
