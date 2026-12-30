const listeners = new Set<{ userId: string; listener: () => void }>();

/**
 * Tells the open pages that a goal or a contribution was saved or deleted after its own page was
 * closed. The page in front has already read the old values then.
 */
export function savingsChanged(userId: string) {
  for (const entry of [...listeners]) if (entry.userId === userId) entry.listener();
}

export function onSavingsChange(userId: string, listener: () => void) {
  const entry = { userId, listener };
  listeners.add(entry);
  return () => { listeners.delete(entry); };
}
