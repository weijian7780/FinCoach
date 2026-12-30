import AsyncStorage from '@react-native-async-storage/async-storage';

// A note that an account has to be closed, kept until its saved session is really gone. It
// survives closing the app, so a logout that was cut off is finished at the next start.
//
// It is written in two places that do not depend on each other: whatever stops the session from
// being removed (a full disk, a locked database) may well stop one of them too.
const NOTE_KEY = 'fincoach.pending-sign-out';
const SECURE_WRITE_WAIT_MS = 2000;

/** 'global': the person asked to sign out everywhere. 'local': only an ended session is cleaned up here. */
export type SignOutScope = 'global' | 'local';
export type PendingSignOut = { userId: string; scope: SignOutScope };

type SecureStore = typeof import('expo-secure-store');

let lastSecureJob: Promise<unknown> = Promise.resolve();

/** Jobs run one at a time, so a slow write can never land after the removal that follows it. */
function askSecureStore<T>(job: (store: SecureStore) => Promise<T>): Promise<T | null> {
  // The secure store does not exist on the web, so there is never a note in it.
  if (process.env.EXPO_OS === 'web') return Promise.resolve(null);
  const run = lastSecureJob.then(() => import('expo-secure-store')).then(job);
  lastSecureJob = run.catch(() => {});
  return run;
}

function inTime<T>(work: Promise<T>, waitMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The secure store did not answer in time.')), waitMs);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** The read that has not been used yet. Asking again waits for it instead of starting another one,
 * so a store that is slower than one wait still gets its answer through. */
let noteRead: Promise<string | null> | null = null;

async function readSecureNote(waitMs: number): Promise<string | null> {
  if (!noteRead) {
    const read = askSecureStore((store) => store.getItemAsync(NOTE_KEY));
    noteRead = read;
    read.catch(() => { noteRead = null; });
  }
  const note = await inTime(noteRead, waitMs);
  noteRead = null;
  return note;
}

/** Never throws: logout goes on without the note when neither place can be written. */
export async function rememberPendingSignOut({ userId, scope }: PendingSignOut): Promise<void> {
  const note = `${scope}:${userId}`;
  await Promise.all([
    AsyncStorage.setItem(NOTE_KEY, note),
    inTime(askSecureStore((store) => store.setItemAsync(NOTE_KEY, note)), SECURE_WRITE_WAIT_MS),
  ].map((write) => write.catch((caught) => console.warn('The logout could not be noted in one place.', caught))));
}

function parseNote(note: string): PendingSignOut {
  const [, scope, userId] = /^(global|local):(.*)$/.exec(note) ?? [];
  // Notes were once only a user id, for a logout the person asked for.
  return userId ? { userId, scope: scope as SignOutScope } : { userId: note, scope: 'global' };
}

/** The logouts that were not finished. `complete` is false when the secure store failed or was too
 * slow. That never means there is no note: from here, a store that is broken for good looks the same
 * as one that fails to read a note it holds. Throws when the main storage cannot be read. */
export async function readPendingSignOuts(secureWaitMs: number): Promise<{ notes: PendingSignOut[]; complete: boolean }> {
  const [main, secure] = await Promise.all([
    AsyncStorage.getItem(NOTE_KEY),
    readSecureNote(secureWaitMs).then(
      (note) => ({ note, read: true }),
      (caught) => { console.warn('The secure store could not be read.', caught); return { note: null, read: false }; },
    ),
  ]);
  return { notes: [main, secure.note].filter((note) => note !== null).map(parseNote), complete: secure.read };
}

/** Never throws. A note that stays behind names one person, so it cannot sign anyone else out. */
export async function forgetPendingSignOut(): Promise<void> {
  await Promise.all([
    AsyncStorage.removeItem(NOTE_KEY),
    inTime(askSecureStore((store) => store.deleteItemAsync(NOTE_KEY)), SECURE_WRITE_WAIT_MS),
  ].map((removal) => removal.catch((caught) => console.warn('An old logout note stayed behind in one place.', caught))));
}
