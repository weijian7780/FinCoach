import { usePathname } from 'expo-router';
import { useEffect, useState, type PropsWithChildren, type ReactNode } from 'react';
import { ActivityIndicator, AppState, BackHandler, Keyboard, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import NetInfo from '@react-native-community/netinfo';
import { AppText } from '@/components/ui/app-text';
import { colors, radius, spacing } from '@/constants/design';
import { useAuth } from '@/lib/auth-context';
import { supabase } from '@/lib/supabase';

type Access = 'checking' | 'active' | 'suspended' | 'unavailable';
type Gate = {
  userId: string | null;
  access: Access;
  /** The app's screens are open. A later check that fails covers them; only suspension or a new account closes them. */
  opened: boolean;
  /** Counts sign-outs, so screens that were in view are rebuilt without the previous person's data. */
  signOuts: number;
};

/** Close financial screens on suspension; server-side RLS remains the actual
 * access boundary. Legacy installations work until the access table is added.
 * `background` runs only while the screens are open, never during the first check. */
export function AccountAccessGate({ background, children }: PropsWithChildren<{ background?: ReactNode }>) {
  const { session, signOut } = useAuth();
  const userId = session?.user.id ?? null;
  // The emailed reset link signs the person in while this form is open. It holds no financial
  // records, so it stays until they finish; the check applies to whatever they open next.
  const resettingPassword = usePathname() === '/auth/reset-password';
  const [gate, setGate] = useState<Gate>({ userId, access: 'checking', opened: userId === null, signOuts: 0 });
  const [retry, setRetry] = useState(0);

  if (gate.userId !== userId) {
    const signedOutInView = userId === null && gate.opened && gate.access === 'active';
    setGate({
      userId,
      access: 'checking',
      opened: signedOutInView,
      signOuts: gate.signOuts + (signedOutInView ? 1 : 0),
    });
  }

  useEffect(() => {
    if (!userId) return;
    let disposed = false;
    let running = false;
    const setAccess = (access: Access) => setGate((current) => (
      current.userId !== userId || current.access === access ? current
        : { ...current, access, opened: current.opened && access !== 'suspended' }
    ));
    const check = async () => {
      if (running) return;
      running = true;
      try {
        const { data, error } = await supabase.from('account_access').select('status').eq('user_id', userId).maybeSingle();
        if (disposed) return;
        if (error?.code === 'PGRST205' || error?.code === '42P01') {
          // Backward compatibility only for an explicitly missing table. Other
          // errors never turn a missing/suspended account into an active one.
          setAccess('active');
        } else if (error) {
          const network = await NetInfo.fetch();
          if (disposed) return;
          setGate((current) => (
            current.userId !== userId || (network.isConnected === false && current.access === 'active')
              ? current
              : { ...current, access: 'unavailable' }
          ));
        } else {
          setAccess(data?.status === 'active' ? 'active' : 'suspended');
        }
      } catch {
        if (!disposed) setAccess('unavailable');
      } finally { running = false; }
    };
    void check();
    const interval = setInterval(() => { void check(); }, 15000);
    const subscription = AppState.addEventListener('change', state => { if (state === 'active') void check(); });
    return () => { disposed = true; clearInterval(interval); subscription.remove(); };
  }, [userId, retry]);

  const allowed = userId === null || gate.access === 'active';
  useEffect(() => {
    if (!allowed || gate.opened || resettingPassword) return;
    // One step after any earlier screens are gone, so the app starts from its first screen.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setGate((current) => ({ ...current, opened: true }));
  }, [allowed, gate.opened, resettingPassword]);

  const covered = !resettingPassword && !(allowed && gate.opened);
  useEffect(() => {
    if (!covered) return;
    Keyboard.dismiss();
    // Back leaves the app from this page. It must not move the covered screens unseen.
    const back = BackHandler.addEventListener('hardwareBackPress', () => { BackHandler.exitApp(); return true; });
    return () => back.remove();
  }, [covered]);

  return <View style={styles.fill}>
    {gate.opened ? background : null}
    {gate.opened || resettingPassword ? (
      <View
        key={gate.signOuts}
        accessibilityElementsHidden={covered}
        importantForAccessibility={covered ? 'no-hide-descendants' : 'auto'}
        pointerEvents={covered ? 'none' : 'auto'}
        style={styles.fill}>
        {children}
      </View>
    ) : null}
    {covered ? (
      <AccountAccessPage
        access={gate.access}
        onRetry={() => { setGate((current) => ({ ...current, access: 'checking' })); setRetry(value => value + 1); }}
        onSignOut={() => { void signOut(); }}
      />
    ) : null}
  </View>;
}

function AccountAccessPage({ access, onRetry, onSignOut }: { access: Access; onRetry: () => void; onSignOut: () => void }) {
  const insets = useSafeAreaInsets();
  return <ScrollView style={styles.page} contentContainerStyle={[styles.container, { paddingTop: insets.top + spacing.xl, paddingBottom: insets.bottom + spacing.xl }]}>
    <View style={styles.card}>
      {access === 'checking' || access === 'active' ? <><ActivityIndicator color={colors.primary} /><AppText style={styles.title}>Checking account access</AppText></> : <>
        <AppText style={styles.title}>{access === 'suspended' ? 'Account suspended' : 'Account access unavailable'}</AppText>
        <AppText style={styles.body}>{access === 'suspended' ? 'Your FinCoach access has been suspended. Your financial records are preserved. Contact the administrator to restore access.' : 'FinCoach could not verify account access. Check your connection and try again.'}</AppText>
        <Pressable accessibilityRole="button" style={styles.button} onPress={onRetry}><AppText style={styles.buttonText}>Check again</AppText></Pressable>
        <Pressable accessibilityRole="button" onPress={onSignOut} style={styles.secondary}><AppText style={styles.link}>Sign out</AppText></Pressable>
      </>}
    </View>
  </ScrollView>;
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  page: { ...StyleSheet.absoluteFill, backgroundColor: colors.background },
  container: { flexGrow: 1, justifyContent: 'center', paddingHorizontal: spacing.lg, backgroundColor: colors.background },
  card: { backgroundColor: colors.surface, borderRadius: radius.xl, padding: spacing.xl, gap: spacing.lg },
  title: { color: colors.text, fontSize: 24, fontWeight: '700', textAlign: 'center' },
  body: { color: colors.mutedText, fontSize: 15, lineHeight: 23, textAlign: 'center' },
  button: { backgroundColor: colors.primary, borderRadius: radius.lg, padding: spacing.md, alignItems: 'center' },
  buttonText: { color: colors.onPrimary, fontWeight: '700', fontSize: 15 },
  secondary: { padding: spacing.sm, alignItems: 'center' },
  link: { color: colors.primary, fontWeight: '700', fontSize: 15 },
});
