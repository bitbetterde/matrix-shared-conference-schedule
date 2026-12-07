import type { Day, Schedule, Talk } from './schedule';

export interface Friend {
  userId: string;
  name: string;
  avatar?: string; // displayable image URL, if the avatar is loaded
}

export type Filter = 'all' | 'mine' | 'friends';

const SLOT_MS = 5 * 60_000;
const SLOT_PX = 14;
const HOUR_MS = 60 * 60_000;

export function friendColor(userId: string): string {
  let h = 0;
  for (let i = 0; i < userId.length; i++) h = (h * 31 + userId.charCodeAt(i)) >>> 0;
  return `hsl(${h % 360} 55% 42%)`;
}

export function initials(name: string): string {
  const words = name.trim().split(/\s+/);
  return ((words[0]?.[0] ?? '?') + (words[1]?.[0] ?? '')).toUpperCase();
}

export function timeFormatter(timeZone: string) {
  const fmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone });
  return (ms: number) => fmt.format(ms);
}

export function durationLabel(talk: Talk): string {
  const min = Math.round((talk.end - talk.start) / 60_000);
  return min >= 60 ? `${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ''}` : `${min}m`;
}

export function Avatar({ friend }: { friend: Friend }) {
  if (friend.avatar) return <img class="chip" src={friend.avatar} alt={friend.name} title={friend.name} />;
  return (
    <span class="chip" style={{ background: friendColor(friend.userId) }} title={friend.name}>
      {initials(friend.name)}
    </span>
  );
}

export function FriendChips({ friends, max = 5 }: { friends: Friend[]; max?: number }) {
  if (!friends.length) return null;
  const shown = friends.slice(0, max);
  return (
    <div class="chips">
      {shown.map((f) => (
        <Avatar friend={f} key={f.userId} />
      ))}
      {friends.length > shown.length && <span class="chip more">+{friends.length - shown.length}</span>}
    </div>
  );
}

interface GridProps {
  schedule: Schedule;
  day: Day;
  favs: Set<string>;
  friendPicks: Map<string, Friend[]>;
  filter: Filter;
  onlyFriend: string | null;
  onToggle: (guid: string) => void;
  onOpen: (talk: Talk) => void;
}

export function DayGrid({ schedule, day, favs, friendPicks, filter, onlyFriend, onToggle, onOpen }: GridProps) {
  if (!day.talks.length) return <p class="empty">No events on this day.</p>;

  const fmt = timeFormatter(schedule.timeZone);
  const t0 = Math.floor(Math.min(...day.talks.map((t) => t.start)) / HOUR_MS) * HOUR_MS;
  const t1 = Math.ceil(Math.max(...day.talks.map((t) => t.end)) / HOUR_MS) * HOUR_MS;
  const rows = (t1 - t0) / SLOT_MS;
  const row = (ms: number) => 2 + Math.round((ms - t0) / SLOT_MS);

  const hours: number[] = [];
  for (let h = t0; h < t1; h += HOUR_MS) hours.push(h);

  return (
    <div class="grid-scroll">
      <div
        class="grid"
        style={{
          gridTemplateColumns: `3.5rem repeat(${day.rooms.length}, minmax(11rem, 1fr))`,
          gridTemplateRows: `auto repeat(${rows}, ${SLOT_PX}px)`,
          minWidth: `${3.5 + day.rooms.length * 11.5}rem`,
        }}
      >
        <div class="corner" style={{ gridRow: 1, gridColumn: 1 }} />
        {day.rooms.map((room, i) => (
          <div class="room" style={{ gridRow: 1, gridColumn: i + 2 }} key={room}>
            {room}
          </div>
        ))}
        {hours.map((h) => (
          <div class="hour-line" style={{ gridRow: row(h), gridColumn: '1 / -1' }} key={`l${h}`} />
        ))}
        {hours.map((h) => (
          <div class="hour" style={{ gridRow: `${row(h)} / span 4`, gridColumn: 1 }} key={`h${h}`}>
            {fmt(h)}
          </div>
        ))}
        {day.talks.map((talk) => {
          const mine = favs.has(talk.guid);
          const friends = friendPicks.get(talk.guid) ?? [];
          const match = onlyFriend
            ? friends.some((f) => f.userId === onlyFriend)
            : filter === 'all' || (filter === 'mine' && mine) || (filter === 'friends' && friends.length > 0);
          return (
            <article
              class={`talk${mine ? ' mine' : ''}${match ? '' : ' dim'}`}
              style={{
                gridRow: `${row(talk.start)} / ${Math.max(row(talk.end), row(talk.start) + 2)}`,
                gridColumn: day.rooms.indexOf(talk.room) + 2,
                '--track': schedule.trackColors[talk.track ?? ''] ?? '#888',
              }}
              onClick={() => onOpen(talk)}
              key={talk.guid}
            >
              <div class="talk-head">
                <span class="time">
                  {fmt(talk.start)} · {durationLabel(talk)}
                </span>
                <button
                  class="star"
                  aria-pressed={mine}
                  aria-label={mine ? 'Remove from my picks' : 'Add to my picks'}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggle(talk.guid);
                  }}
                >
                  {mine ? '★' : '☆'}
                </button>
              </div>
              <h3>{talk.title}</h3>
              {talk.persons.length > 0 && <p class="persons">{talk.persons.join(', ')}</p>}
              <FriendChips friends={friends} />
            </article>
          );
        })}
      </div>
    </div>
  );
}
