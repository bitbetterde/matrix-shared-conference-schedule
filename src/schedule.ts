// Loads a frab/pretalx/hub style schedule.json and reduces it to what the UI needs.

export const DEFAULT_SCHEDULE_URL = 'https://api.events.ccc.de/congress/2026/schedule.json';

export interface Talk {
  guid: string;
  title: string;
  subtitle?: string;
  start: number; // epoch ms
  end: number; // epoch ms
  room: string;
  track?: string;
  type?: string;
  language?: string;
  abstract?: string;
  persons: string[];
  url?: string;
}

export interface Day {
  index: number;
  date: string; // YYYY-MM-DD
  rooms: string[];
  talks: Talk[];
}

export interface Schedule {
  sourceUrl: string;
  acronym: string;
  title: string;
  version: string;
  timeZone: string;
  trackColors: Record<string, string>;
  days: Day[];
}

function parseDuration(value: unknown): number {
  const parts = String(value ?? '0:00').split(':').map(Number);
  const [h = 0, m = 0] = parts;
  return (h * 60 + m) * 60_000;
}

export function parseSchedule(raw: any, sourceUrl: string): Schedule {
  const conf = raw?.schedule?.conference;
  if (!conf || !Array.isArray(conf.days)) throw new Error('Not a schedule.json: schedule.conference.days is missing');

  const roomOrder: string[] = Array.isArray(conf.rooms) ? conf.rooms.map((r: any) => r.name) : [];
  const trackColors: Record<string, string> = {};
  for (const t of conf.tracks ?? []) if (t?.name && t?.color) trackColors[t.name] = t.color;

  const days: Day[] = conf.days.map((d: any) => {
    const talks: Talk[] = [];
    for (const [roomName, events] of Object.entries<any[]>(d.rooms ?? {})) {
      for (const ev of events) {
        const start = Date.parse(ev.date);
        if (!ev.guid || Number.isNaN(start)) continue;
        const end = ev.end ? Date.parse(ev.end) : start + parseDuration(ev.duration);
        talks.push({
          guid: ev.guid,
          title: ev.title ?? '(untitled)',
          subtitle: ev.subtitle || undefined,
          start,
          end: end > start ? end : start + 30 * 60_000,
          room: roomName,
          track: ev.track || undefined,
          type: ev.type || undefined,
          language: ev.language || undefined,
          abstract: ev.abstract || undefined,
          persons: (ev.persons ?? []).map((p: any) => p.public_name ?? p.name).filter(Boolean),
          url: ev.url || undefined,
        });
      }
    }
    talks.sort((a, b) => a.start - b.start);
    const used = new Set(talks.map((t) => t.room));
    const rooms = [...roomOrder.filter((r) => used.has(r)), ...[...used].filter((r) => !roomOrder.includes(r))];
    return { index: d.index, date: d.date, rooms, talks };
  });

  return {
    sourceUrl,
    acronym: conf.acronym ?? sourceUrl,
    title: conf.title ?? 'Schedule',
    version: raw.schedule.version ?? '',
    timeZone: conf.time_zone_name ?? 'UTC',
    trackColors,
    days,
  };
}

const cacheKey = (url: string) => `schedule:${url}`;

export function cachedSchedule(url: string): Schedule | null {
  try {
    const raw = localStorage.getItem(cacheKey(url));
    return raw ? (JSON.parse(raw) as Schedule) : null;
  } catch {
    return null;
  }
}

export async function fetchSchedule(url: string): Promise<Schedule> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Schedule request failed: HTTP ${res.status}`);
  const schedule = parseSchedule(await res.json(), url);
  try {
    localStorage.setItem(cacheKey(url), JSON.stringify(schedule));
  } catch {
    // Storage full: the app still works, just without the offline copy.
  }
  return schedule;
}

export function allowedScheduleUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname));
  } catch {
    return false;
  }
}
