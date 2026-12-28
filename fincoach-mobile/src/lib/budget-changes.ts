type Listener = (month: string | null) => void;

const listeners = new Set<{ userId: string; listener: Listener }>();

/**
 * Tells the open screens that a budget was saved or deleted. A write can finish after its own screen
 * was closed, when the screen behind it has already read the old values. A null month means the
 * categories changed, which every month shows.
 */
export function budgetChanged(userId: string, month: string | null) {
  for (const entry of [...listeners]) if (entry.userId === userId) entry.listener(month);
}

export function onBudgetChange(userId: string, listener: Listener) {
  const entry = { userId, listener };
  listeners.add(entry);
  return () => { listeners.delete(entry); };
}
