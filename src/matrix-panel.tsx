import { useState } from 'preact/hooks';
import {
  MatrixClient,
  discoverHomeserver,
  loginFlows,
  loginWithPassword,
  ssoRedirectUrl,
  type Room,
  type Session,
} from './matrix';

export const SSO_PENDING_KEY = 'ssoHomeserver';

interface Props {
  client: MatrixClient | null;
  activeRoomId: string | null;
  scheduleUrl: string;
  onLogin: (session: Session) => void;
  onLogout: () => void;
  onSelectRoom: (roomId: string | null) => void;
  onClose: () => void;
}

export function MatrixPanel(props: Props) {
  return (
    <div class="backdrop" onClick={props.onClose}>
      <div class="dialog" role="dialog" aria-label="Matrix connection" onClick={(e) => e.stopPropagation()}>
        <button class="close" aria-label="Close" onClick={props.onClose}>
          ×
        </button>
        {props.client ? <Rooms {...props} client={props.client} /> : <Login onLogin={props.onLogin} />}
      </div>
    </div>
  );
}

function Login({ onLogin }: { onLogin: (s: Session) => void }) {
  const [server, setServer] = useState(localStorage.getItem('lastHomeserver') ?? 'matrix.org');
  const [user, setUser] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const run = async (fn: (baseUrl: string, flows: string[]) => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      const baseUrl = await discoverHomeserver(server);
      localStorage.setItem('lastHomeserver', server);
      await fn(baseUrl, await loginFlows(baseUrl));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const password_ = () =>
    run(async (baseUrl, flows) => {
      if (!flows.includes('m.login.password')) throw new Error('This homeserver does not offer password login. Try single sign-on.');
      onLogin(await loginWithPassword(baseUrl, user, password));
    });

  const sso = () =>
    run(async (baseUrl, flows) => {
      if (!flows.includes('m.login.sso')) throw new Error('This homeserver does not offer single sign-on.');
      sessionStorage.setItem(SSO_PENDING_KEY, baseUrl);
      location.href = ssoRedirectUrl(baseUrl, location.origin + location.pathname);
    });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void password_();
      }}
    >
      <h2>Connect to Matrix</h2>
      <p class="hint">Sign in to share your picks with a room and see what your friends picked.</p>
      <label>
        Homeserver
        <input value={server} onInput={(e) => setServer(e.currentTarget.value)} placeholder="matrix.org or https://…" required />
      </label>
      <label>
        Username
        <input value={user} onInput={(e) => setUser(e.currentTarget.value)} autocomplete="username" />
      </label>
      <label>
        Password
        <input type="password" value={password} onInput={(e) => setPassword(e.currentTarget.value)} autocomplete="current-password" />
      </label>
      {error && <p class="error">{error}</p>}
      <div class="actions">
        <button type="submit" class="primary" disabled={busy || !user || !password}>
          Log in
        </button>
        <button type="button" disabled={busy} onClick={() => void sso()}>
          Use single sign-on
        </button>
      </div>
    </form>
  );
}

function Rooms({ client, activeRoomId, scheduleUrl, onLogout, onSelectRoom }: Props & { client: MatrixClient }) {
  const [newName, setNewName] = useState('');
  const [enableId, setEnableId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [widgetAdded, setWidgetAdded] = useState('');

  const byLabel = (a: Room, b: Room) => client.roomLabel(a).localeCompare(client.roomLabel(b));
  const enabled = [...client.rooms.values()].filter((r) => r.scheduleUrl).sort(byLabel);
  const checking = client.discovery;
  const others = client.otherRooms;
  const loadingOthers = client.otherRoomsProgress;

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <h2>Matrix</h2>
      <p class="hint">
        Signed in as <strong>{client.userId}</strong>{' '}
        <button class="link" onClick={onLogout}>
          Log out
        </button>
      </p>
      {client.error && <p class="error">Sync problem: {client.error}</p>}

      <h3>Share picks with</h3>
      {checking && (
        <p class="hint">
          Looking through your rooms… {checking.total > 0 && `${checking.done} of ${checking.total}`}
        </p>
      )}
      {!checking && !client.synced && <p class="hint">Loading picks…</p>}
      {!checking && client.synced && enabled.length === 0 && <p class="hint">None of your rooms is set up for schedule sharing yet.</p>}
      <ul class="rooms">
        {enabled.map((r) => (
          <li key={r.id}>
            <label class="radio">
              <input type="radio" name="room" checked={r.id === activeRoomId} onChange={() => onSelectRoom(r.id)} />
              <span>
                {client.roomLabel(r)}
                <small>
                  {r.selections.size} {r.selections.size === 1 ? 'person' : 'people'} sharing
                  {!client.canSendSelection(r) && ' · read-only for you'}
                </small>
              </span>
            </label>
          </li>
        ))}
        {activeRoomId && (
          <li>
            <label class="radio">
              <input type="radio" name="room" checked={false} onChange={() => onSelectRoom(null)} />
              <span>Nobody (keep picks on this device)</span>
            </label>
          </li>
        )}
      </ul>

      {activeRoomId && client.rooms.has(activeRoomId) && (
        <p>
          <button
            disabled={busy || widgetAdded === activeRoomId}
            onClick={() =>
              void run(async () => {
                await client.addWidget(activeRoomId, location.origin + location.pathname);
                setWidgetAdded(activeRoomId);
              })
            }
          >
            {widgetAdded === activeRoomId ? 'Added to the room' : 'Add as a widget to this room'}
          </button>{' '}
          <span class="hint">Lets members open the schedule inside Element. Needs admin rights in the room.</span>
        </p>
      )}

      <h3>Create a group room</h3>
      <form
        class="row"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            onSelectRoom(await client.createRoom(newName.trim(), scheduleUrl));
            setNewName('');
          });
        }}
      >
        <input value={newName} onInput={(e) => setNewName(e.currentTarget.value)} placeholder="Room name" required />
        <button type="submit" disabled={busy || !newName.trim()}>
          Create
        </button>
      </form>
      <p class="hint">Invite your friends to the room from your usual Matrix app.</p>

      <h3>Use an existing room</h3>
      {!others && (
        <p>
          <button disabled={!!checking || !!loadingOthers} onClick={() => void run(() => client.loadOtherRooms())}>
            {loadingOthers ? `Loading rooms… ${loadingOthers.done} of ${loadingOthers.total}` : 'Show my rooms'}
          </button>
        </p>
      )}
      {others && others.length === 0 && <p class="hint">No other named rooms found.</p>}
      {others && others.length > 0 && (
        <form
          class="row"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await client.enableRoom(enableId, scheduleUrl);
              onSelectRoom(enableId);
              setEnableId('');
            });
          }}
        >
          <select value={enableId} onChange={(e) => setEnableId(e.currentTarget.value)} required>
            <option value="">Choose a room…</option>
            {others.map((r) => (
              <option value={r.id} key={r.id}>
                {r.name}
              </option>
            ))}
          </select>
          <button type="submit" disabled={busy || !enableId}>
            Enable
          </button>
        </form>
      )}
      <p class="hint">You need to be an admin of the room. This changes its permissions so every member can publish their own picks.</p>
      {error && <p class="error">{error}</p>}
    </div>
  );
}
