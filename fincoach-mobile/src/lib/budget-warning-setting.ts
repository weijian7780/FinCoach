import AsyncStorage from '@react-native-async-storage/async-storage';

import { DEFAULT_BUDGET_WARNING_PERCENT, normalizeBudgetWarningPercent } from './alerts-domain';

/**
 * The budget warning percentage is a phone-only setting: it is kept in this device's
 * storage, not in the database, so it does not sync to other phones or go into backups.
 * Stored per user so two accounts on one phone keep their own choice.
 */
function storageKey(userId: string) {
  return `fincoach:budget-warning-percent:${userId}`;
}

export async function loadBudgetWarningPercent(userId: string): Promise<number> {
  try {
    const saved = await AsyncStorage.getItem(storageKey(userId));
    return normalizeBudgetWarningPercent(saved === null ? null : Number(saved));
  } catch {
    return DEFAULT_BUDGET_WARNING_PERCENT;
  }
}

export async function saveBudgetWarningPercent(userId: string, percent: number): Promise<number> {
  const value = normalizeBudgetWarningPercent(percent);
  await AsyncStorage.setItem(storageKey(userId), String(value));
  return value;
}
