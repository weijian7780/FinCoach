import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * A short list kept on this phone only, one per account, like the budget warning setting.
 * Changes run one at a time. If the phone's storage fails, the list still works until the
 * app closes, so it can never stop a transaction from being saved. `parse` reads one stored
 * entry, including one written by an older version of the app, or returns null to skip it.
 */
export function phoneList<T>(name: string, parse: (entry: unknown) => T | null) {
  const loaded = new Map<string, T[]>();
  let turn: Promise<unknown> = Promise.resolve();
  const key = (userId: string) => `fincoach:${name}:${userId}`;

  async function load(userId: string): Promise<T[]> {
    const known = loaded.get(userId);
    if (known) return known;
    let entries: T[] = [];
    try {
      const saved: unknown = JSON.parse(await AsyncStorage.getItem(key(userId)) ?? '[]');
      if (Array.isArray(saved)) entries = saved.map(parse).filter((entry) => entry !== null);
    } catch { /* Unreadable: start again with an empty list. */ }
    loaded.set(userId, entries);
    return entries;
  }

  function change(userId: string, edit: (entries: T[]) => T[]): Promise<void> {
    const next = turn.then(async () => {
      const entries = edit(await load(userId));
      loaded.set(userId, entries);
      try {
        if (entries.length) await AsyncStorage.setItem(key(userId), JSON.stringify(entries));
        else await AsyncStorage.removeItem(key(userId));
      } catch { /* Kept in memory. */ }
    });
    // A change that failed must not stop the ones after it.
    turn = next.catch(() => {});
    return next;
  }

  async function read(userId: string): Promise<T[]> {
    await turn;
    return [...await load(userId)];
  }

  return { read, change };
}
