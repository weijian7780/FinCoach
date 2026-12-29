import { fetchAllRows } from '@/lib/pagination';
import { supabase } from '@/lib/supabase';
import type { Budget, Category } from '@/lib/types';

// First day of the current month as YYYY-MM-DD (the key BUDGET rows are stored under).
export function currentMonthStart() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  return `${now.getFullYear()}-${month}-01`;
}

// ---------- CATEGORY (shared lookup) ----------
export async function fetchCategories() {
  return fetchAllRows<Category>(() => supabase
    .from('categories')
    .select('*', { count: 'exact' })
    .order('id', { ascending: true }));
}

// ---------- USER_CATEGORIES (which categories the user tracks) ----------
// Saving replaces the whole set, so a cut-off list must never look complete.
export async function fetchTrackedCategoryIds(userId: string) {
  const rows = await fetchAllRows<{ id: number }>(() => supabase
    .from('user_categories')
    .select('id:category_id', { count: 'exact' })
    .eq('user_id', userId)
    .order('category_id', { ascending: true }));
  return rows.map((row) => row.id);
}

// Replace the user's tracked set with exactly `categoryIds`.
export async function setTrackedCategories(userId: string, categoryIds: number[]) {
  const { error } = await supabase.rpc('replace_tracked_categories', { p_user_id: userId, p_category_ids: categoryIds });
  if (error) throw error;
}

// ---------- BUDGET (per category, per month) ----------
export async function fetchBudgets(userId: string, month: string) {
  const { data, error } = await supabase.from('budgets').select('*').eq('user_id', userId).eq('month', month);
  if (error) throw error;
  return (data ?? []) as Budget[];
}

export async function upsertBudget(userId: string, categoryId: number, amount: number, month: string) {
  const { error } = await supabase.from('budgets').upsert(
    { user_id: userId, category_id: categoryId, amount, month, updated_at: new Date().toISOString() },
    { onConflict: 'user_id,category_id,month' },
  );
  if (error) throw error;
}

export async function deleteBudget(userId: string, categoryId: number, month: string) {
  const { error } = await supabase
    .from('budgets')
    .delete()
    .eq('user_id', userId)
    .eq('category_id', categoryId)
    .eq('month', month);
  if (error) throw error;
}
