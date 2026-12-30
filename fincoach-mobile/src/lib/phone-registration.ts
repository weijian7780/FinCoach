import { deactivateDevice, refreshDeviceRegistration, registerDevice } from '@/lib/alerts';
import { within } from '@/lib/auth-session';
import { getCurrentExpoPushToken, registerForPushNotifications, setCurrentExpoPushToken, type NotificationSdk } from '@/lib/notification-platform';
import { forgetPhoneToken, readPhoneTokens, savePhoneToken } from '@/lib/phone-tokens';

// The server sends an account's notifications to the phones on its list, and a phone belongs to
// whoever registered it last. So these requests go one at a time: a logout must reach the server
// after a registration that is still on its way, or the phone would stay with the person who left.
// What the app cannot do is take back a registration that the server finishes only after the logout.
// The server refuses one whose login it knows has ended. It does not refuse one that had passed this
// check already, or one of a logout that it never heard of. Only a change on the server can.

// A stuck request must not keep the others waiting for ever. It is cancelled, if it has not left yet.
const TURN_LIMIT_MS = 15_000;
// A logout must also work without a connection, so it waits this long in all, and its own requests
// have to leave within that time.
const LOGOUT_LIMIT_MS = 3000;
const LOGOUT_TURN_LIMIT_MS = 2500;

let lastTurn: { done: Promise<unknown>; cancel: () => void } = { done: Promise.resolve(), cancel: () => {} };

function inTurn<T>(request: (signal: AbortSignal) => Promise<T>, limitMs = TURN_LIMIT_MS): Promise<T> {
  const before = lastTurn;
  const controller = new AbortController();
  const turn = within(before.done, limitMs).then(() => {
    before.cancel();
    return request(controller.signal);
  });
  lastTurn = { done: turn.catch(() => {}), cancel: () => controller.abort() };
  return turn;
}

type Login = {
  userId: string;
  /** Checks the registration once more, unless this login is over. */
  recheck: () => void;
  stop: () => void;
};
/** The last login since the app was started. The same person who signs in again gets a new one. */
let latest: Login | null = null;
/** Tokens this person had on this phone before. They leave the list once the new one is on it. */
const outdated = new Set<string>();

/** Whether the same request may work a moment later: there was no answer, or the server was in
 * trouble. Anything else is a decision of the server, which it would only repeat. */
function mayPass(error: unknown): boolean {
  const { status } = (error as { context?: { status?: number } } | null)?.context ?? {};
  return status === undefined || status >= 500 || status === 408 || status === 429;
}

/** Takes a token off the list of its owner, for a login that may be over when the answer comes. */
async function takeOffList(token: string, owner: string | undefined, login: Login | null): Promise<void> {
  try {
    await deactivateDevice(token);
    // Somebody who has signed in since may have this token in their list and on the note again.
    if (latest !== login) return;
    outdated.delete(token);
    if (owner) void forgetPhoneToken(owner, token);
  } finally {
    // The owner is back, and the server may have done this only after the new registration. That is
    // checked once, also after an error, which does not say whether it was done.
    if (latest !== login && latest?.userId === owner) latest?.recheck();
  }
}

/** Takes this phone off the list of the person who is logging out, also right after a start, when
 * only the note on this phone knows its token. Never throws, and ends in time for a logout without a
 * connection. Nothing is sent after that: it would go out without a login, or speak for the next person. */
export async function removeThisPhone(userId: string | null): Promise<void> {
  const leaving = latest;
  // Nothing may be registered from here on, also when the page has not noticed the logout yet.
  leaving?.stop();
  // The phone's storage may have been unable to say who is leaving.
  const owner = userId ?? leaving?.userId;
  let isOver = false;

  async function takeOff(token: string) {
    for (let attempt = 1; attempt <= 2 && !isOver && latest === leaving; attempt += 1) {
      try { return await takeOffList(token, owner, leaving); }
      catch (error) { if (!mayPass(error)) return; }
    }
  }

  const known = [getCurrentExpoPushToken(), ...outdated].filter((token) => token !== null);
  // Read while the requests before this one finish. A slow store does not hold up the known tokens.
  const noted = owner ? readPhoneTokens(owner) : Promise.resolve([]);
  await within(inTurn(() => Promise.all([
    ...known.map(takeOff),
    noted.then((tokens) => Promise.all(tokens.filter((token) => !known.includes(token)).map(takeOff))),
  ]), LOGOUT_TURN_LIMIT_MS), LOGOUT_LIMIT_MS);
  isOver = true;
}

type Phone = {
  userId: string;
  loadSdk: () => Promise<NotificationSdk>;
  platform: string;
  projectId: string;
  deviceName: string | null;
  /** Explains what the notifications are for. The phone's own question comes after a yes. */
  askPermission: () => Promise<boolean>;
};

/** Keeps this phone registered for the person who is signed in, until `stop`. Call `check` whenever
 * the app comes back: the server takes a phone off its list when a notification could not be
 * delivered, and the phone itself can get a new token. */
export function keepPhoneRegistered({ askPermission, deviceName, loadSdk, platform, projectId, userId }: Phone) {
  // What is known about the person before is not about this one.
  setCurrentExpoPushToken(null);
  outdated.clear();
  let stopped = false;
  let busy = false;
  let again = false;
  let mayAsk = true;
  /** The token this person was last registered with. */
  let mine: string | null = null;

  /** Whether the server now has this phone on the list of this person. */
  const ask = (request: (signal: AbortSignal) => Promise<{ active: boolean }>) =>
    inTurn(async (signal) => !stopped && (await request(signal)).active === true);

  const register = (token: string) => ask(async (signal) => {
    try { return await registerDevice(token, platform === 'ios' ? 'ios' : 'android', deviceName, undefined, signal); }
    // It ended after its person had left, and may have taken the phone from the one who is here now.
    finally { if (stopped) latest?.recheck(); }
  });

  /** The phone's token, or null when the user does not allow notifications. */
  async function readToken(): Promise<string | null> {
    const sdk = await loadSdk();
    const read = (requestIfNeeded: boolean) => registerForPushNotifications({ sdk, platform, projectId, requestIfNeeded });
    let result = await read(false);
    if (result.status === 'undetermined' && mayAsk && !stopped) {
      mayAsk = false;
      if (await askPermission() && !stopped) result = await read(true);
    }
    return result.token;
  }

  async function synchronize() {
    const before = mine;
    // Looking the token up needs a connection to Expo. Without it the known one can still be checked.
    const token = await readToken().catch((error: unknown) => { if (before) return before; throw error; });
    if (!token || stopped) return;
    if (before && before !== token) outdated.add(before);
    outdated.delete(token);
    // Known before the request leaves, so that a logout meanwhile also takes the phone off the list.
    mine = token;
    setCurrentExpoPushToken(token);
    // The note also knows the tokens from before the app was started.
    const noted = await savePhoneToken(userId, token);
    if (stopped) return;
    noted.filter((old) => old !== token).forEach((old) => outdated.add(old));
    // Not on the list, or no answer: register again.
    const isListed = before === token && await ask((signal) => refreshDeviceRegistration(token, undefined, signal)).catch(() => false);
    if (!isListed && !await register(token)) return;
    for (const old of [...outdated]) {
      await inTurn(async () => { if (!stopped) await takeOffList(old, userId, login); }).catch((error: unknown) => console.warn('An old notification token will be taken off the list later.', error));
    }
  }

  async function check() {
    // Also while the permission question is open: closing it brings the app back too.
    if (busy || stopped) return;
    busy = true;
    do {
      again = false;
      try {
        await synchronize();
      } catch (error) {
        console.warn('Notification registration will retry when FinCoach returns to foreground.', error);
      }
    } while (again && !stopped);
    busy = false;
    // Only the first check may ask. After that the question would interrupt whatever the user is doing.
    mayAsk = false;
  }

  const login: Login = {
    userId,
    recheck: () => { again = true; void check(); },
    stop: () => { stopped = true; },
  };
  latest = login;
  return { check, stop: login.stop };
}
