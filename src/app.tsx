import { useEffect, useMemo, useReducer, useRef, useState } from 'preact/hooks';
import { DayGrid, FriendChips, durationLabel, friendColor, initials, timeFormatter, type Filter, type Friend } from './grid';
import { MatrixClient, loginWithToken, type Session } from './matrix';
import { MatrixPanel, SSO_PENDING_KEY } from './matrix-panel';
import { DEFAULT_SCHEDULE_URL, allowedScheduleUrl, cachedSchedule, fetchSchedule, type Schedule, type Talk } from './schedule';

const SESSION_KEY = 'matrixSession';
const favKey = (acronym: string) => `favs:${acronym}`;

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

export function App() {
  const [scheduleUrl, setScheduleUrl] = useState(DEFAULT_SCHEDULE_URL);
  const [schedule, setSchedule] = useState<Schedule | null>(null);
  const [loadError, setLoadError] = useState('');
  const [dayIndex, setDayIndex] = useState(0);
  const [filter, setFilter] = useState<Filter>('all');
  const [openTalk, setOpenTalk] = useState<Talk | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [syncError, setSyncError] = useState('');

  const [session, setSession] = useState<Session | null>(loadSession);
  const client = useMemo(() => (session ? new MatrixClient(session) : null), [session]);
  const [activeRoomId, setActiveRoomId] = useState<string | null>(localStorage.getItem('activeRoom'));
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
    if (!client || !room || !scheduleReady) return;
    if (room.scheduleUrl && room.scheduleUrl !== scheduleUrl) return;
    const key = `${room.id}|${scheduleReady.acronym}`;
    if (mergedFor.current === key) return;
    mergedFor.current = key;
    client.loadMembers(room.id).catch(() => undefined);
    const remote = room.selections.get(client.userId) ?? [];
    const merged = new Set([...favsRef.current, ...remote]);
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
      const friend = { userId, name: room.members?.get(userId) ?? userId.slice(1).split(':')[0] };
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

  // --- render -------------------------------------------------------------
  const day = scheduleReady?.days[dayIndex];
  const connection = !client ? 'Connect to Matrix' : room ? client.roomLabel(room) : activeRoomId && !client.synced ? 'Connecting…' : 'Choose a room';

  return (
    <>
      <header class="top">
        <div class="title">
          <h1>{scheduleReady?.title ?? 'Shared conference schedule'}</h1>
          <button class={`connection${room ? ' on' : ''}`} onClick={() => setPanelOpen(true)}>
            <span class="dot" />
            {connection}
          </button>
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
                <button role="tab" aria-selected={filter === value} disabled={value === 'friends' && !room} onClick={() => setFilter(value)} key={value}>
                  {label}
                </button>
              ))}
            </div>
          </nav>
        )}
        {friends.length > 0 && (
          <div class="legend">
            {friends.map((f) => (
              <span class="legend-item" key={f.userId} title={f.userId}>
                <span class="chip" style={{ background: friendColor(f.userId) }}>
                  {initials(f.name)}
                </span>
                {f.name} <small>{f.count}</small>
              </span>
            ))}
          </div>
        )}
        {room && client && !client.canSendSelection(room) && <p class="notice">You can see picks in this room, but its permissions do not let you share yours.</p>}
        {(syncError || loadError) && <p class="notice error">{syncError || loadError}</p>}
      </header>

      <main>
        {!scheduleReady && !loadError && <p class="empty">Loading schedule…</p>}
        {scheduleReady && day && (
          <DayGrid schedule={scheduleReady} day={day} favs={favs} friendPicks={friendPicks} filter={filter} onToggle={toggle} onOpen={setOpenTalk} />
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
          client={client}
          activeRoomId={activeRoomId}
          scheduleUrl={scheduleUrl}
          onLogin={login}
          onLogout={() => {
            void client?.logout();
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
