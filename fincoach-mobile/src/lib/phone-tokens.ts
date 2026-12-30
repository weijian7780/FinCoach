import { within } from '@/lib/auth-session';

// A note on this phone of the notification tokens that may still be on somebody's list at the
// server. The app only learns its token by asking Expo, so without the note a logout right after a
// restart would not know what to take off the list. A token is written down before it is registered
// and leaves the note only once the server has taken it off. Nothing here ever throws: while the
// store does not work, the app goes on with the tokens it knows itself, and leaves the note as it is.
const NOTE_KEY = 'fincoach.phone-tokens';
/** A store that does not answer must not hold up a registration or a logout. */
const STORE_WAIT_MS = 2000;

type SecureStore = typeof import('expo-secure-store');
type Note = { userId: string; tokens: string[] };

let lastJob: Promise<unknown> = Promise.resolve();

/** Jobs run one at a time, so a slow write can never land after the removal that follows it.
 * The answer is undefined when the store fails or takes too long. */
function askStore<T>(job: (store: SecureStore) => Promise<T>): Promise<T | undefined> {
  // The secure store does not exist on the web, and neither do push notifications.
  if (process.env.EXPO_OS === 'web') return Promise.resolve(undefined);
  const run = lastJob.then(() => import('expo-secure-store')).then(job);
  lastJob = run.catch((caught) => console.warn('The note about this phone could not be used.', caught));
  return within(run, STORE_WAIT_MS);
}

/** Throws when the store cannot read just now. That says nothing about the note, which may hold a
 * token that nobody else knows, so it must not be replaced then. An entry that is lost for good, for
 * example after the app was installed again, does not throw: the store says that there is none. */
async function readNote(store: SecureStore, userId: string): Promise<string[]> {
  const saved = await store.getItemAsync(NOTE_KEY).catch(() => store.getItemAsync(NOTE_KEY));
  let note: Partial<Note> | null = null;
  try { note = JSON.parse(saved ?? 'null') as Partial<Note> | null; } catch { /* Damaged, so it says nothing. */ }
  // Only the server's list of the same person can be changed with their login.
  return note?.userId === userId && Array.isArray(note.tokens) ? note.tokens : [];
}

const writeNote = (store: SecureStore, note: Note) => store.setItemAsync(NOTE_KEY, JSON.stringify(note));

/** Writes a token of this person down, and returns all that are on the note. A phone belongs to
 * whoever registered it last, so the note of somebody else is replaced. Call it at every check of the
 * registration: what the store could not do this time is made up for at the next one. */
export async function savePhoneToken(userId: string, token: string): Promise<string[]> {
  return await askStore(async (store) => {
    const tokens = await readNote(store, userId);
    if (tokens.includes(token)) return tokens;
    await writeNote(store, { userId, tokens: [...tokens, token] });
    return [...tokens, token];
  }) ?? [];
}

/** The tokens on the note, when it is about this person. */
export async function readPhoneTokens(userId: string): Promise<string[]> {
  return await askStore((store) => readNote(store, userId)) ?? [];
}

/** Call this once the server has taken the token off the list of this person. */
export async function forgetPhoneToken(userId: string, token: string): Promise<void> {
  await askStore(async (store) => {
    const tokens = await readNote(store, userId);
    if (!tokens.includes(token)) return;
    const others = tokens.filter((other) => other !== token);
    if (others.length) await writeNote(store, { userId, tokens: others });
    else await store.deleteItemAsync(NOTE_KEY);
  });
}
