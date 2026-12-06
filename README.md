# Shared conference schedule

A web app that shows a conference timetable (frab/pretalx/hub `schedule.json`) and lets a group of
friends see each other's picks. Picks are stored in a Matrix room, so there is no backend of its own.

## Run

```bash
npm install
npm run dev      # app on http://localhost:5173
npm run mock     # optional: fake homeserver on http://localhost:8008
```

To try it without a real Matrix account, start the mock, click "Connect to Matrix", use
`http://localhost:8008` as homeserver, any username and the password `demo`. The mock has a room
"40C3 crew" with three friends (one of them changes a pick every 15 seconds) and a room
"Flat share" that you can enable yourself.

## Use as a widget in Element

The same app runs as a room widget. It then needs no login: Element reads and writes the room
state for it, after each user approved the requested permissions once.

1. Set the room up with the standalone app ("Create a group room" or "Use an existing room").
   This is what allows every member to publish picks.
2. Add the widget, either with "Add as a widget to this room" in the standalone app, or in Element:

   ```
   /addwidget https://<where-the-app-is-hosted>/?matrix_user_id=$matrix_user_id&matrix_room_id=$matrix_room_id
   ```

`matrix_user_id` is required; `schedule=<url>` is optional and used when the room has no config
event. The widget asks to send its user's own selection event, to receive selection, config and
member events, and to download media (for avatars; optional).

To test without Element, run `npm run mock` and `npm run dev`, then open
`http://localhost:5173/widget-host.html`. That page embeds the app as a widget using the host side
of `matrix-widget-api`, the library Element uses. Options: `?user=<name>`, `?room=<room name>`,
`?deny=<part of a capability>`, `?nouser`.

## How it stores data

- `de.bitbetter.conference_schedule.config` (state key empty): `{ "schedule_url": "…" }`.
  A room with this event is offered under "Share picks with".
- `de.bitbetter.conference_schedule.selection` (state key = the user's Matrix ID):
  `{ "favorites": ["<talk guid>", …] }`. Matrix only lets a user write state under their own ID,
  and the app ignores events where sender and state key differ.
- The room's power levels must allow everyone to send the selection event. "Create a group room"
  and "Use an existing room" set this up.

Picks are also kept in the browser's local storage, so the app works without Matrix. One room is
active at a time; selecting a room merges your local picks with what you already shared there.

The app never syncs the whole account. It first finds the rooms that carry the config event, using
sliding sync (MSC4186) where the homeserver offers it and one small request per joined room
otherwise, and then runs a normal `/sync` limited to those rooms. The list is cached per user.
`SLIDING=0 npm run mock` makes the mock behave like a server without sliding sync.

State events are not end-to-end encrypted: homeserver admins of the room's members can read picks.

## Layout

- `src/schedule.ts` – load and parse the schedule
- `src/matrix.ts` – minimal Matrix client (login, filtered `/sync`, state events)
- `src/widget-client.ts` – the same job through the widget API when embedded
- `src/share-client.ts` – the interface both implement
- `widget-host.html`, `src/dev/widget-host.ts` – development stand-in for Element
- `src/app.tsx`, `src/grid.tsx`, `src/matrix-panel.tsx` – UI (Preact)
- `mock/server.mjs` – fake homeserver for development

## Deploy

`.github/workflows/deploy.yml` builds the app and publishes `dist/` to GitHub Pages on every push
to `main`. In the repository settings, set Pages → Source to "GitHub Actions" once.
