import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ScrollView } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { AppButton } from '@/components/ui/app-button';
import { AuthCard } from '@/components/ui/auth-card';
import { FormError } from '@/components/ui/form-error';
import { TextField } from '@/components/ui/text-field';
import { colors, spacing } from '@/constants/design';
import { isBusyAnswer, isSessionEnded } from '@/lib/auth-recovery';
import { supabase } from '@/lib/supabase';

type LinkCheck = { status: 'checking' | 'confirmed' | 'rejected'; message: string | null };

const SLOW_LINK_MS = 15_000;
const CHECKING: LinkCheck = { status: 'checking', message: null };
const LINK_MISSING: LinkCheck = {
  status: 'rejected',
  message: 'This page only works from the link in a reset email. Request a new reset email and open it on this phone.',
};
const LINK_ENDED: LinkCheck = {
  status: 'rejected',
  message: 'This reset link has expired, was already used or is not valid. Request a new reset email and open it on this phone.',
};
const LINK_NOT_CHECKED: LinkCheck = {
  status: 'rejected',
  message: 'FinCoach could not check this reset link. Make sure the phone is online and has free storage space, then request a new reset email.',
};

export default function ResetPasswordScreen() {
  // Supabase opens the page with a code, or with an error when the link has already expired.
  const { code, error: linkError } = useLocalSearchParams<{ code?: string; error?: string }>();
  const insets = useSafeAreaInsets();
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [checked, setChecked] = useState<{ code: string; link: LinkCheck } | null>(null);
  // Only the answer about this very link counts, not one about a link opened before it.
  const link = linkError ? LINK_ENDED : !code ? LINK_MISSING : checked?.code === code ? checked.link : CHECKING;

  useEffect(() => {
    if (!code || linkError) {
      return;
    }
    let current = true;
    const answer = (result: LinkCheck) => { if (current) setChecked({ code, link: result }); };
    const slow = setTimeout(() => answer({
      status: 'checking',
      message: 'Checking your reset link is taking longer than usual. Keep waiting, or request a new reset email.',
    }), SLOW_LINK_MS);

    // A link works once: after any failure Supabase forgets it, so only a new email helps.
    supabase.auth.exchangeCodeForSession(code).then(({ data, error: refusal }) => {
      if (data.session && !refusal) answer({ status: 'confirmed', message: null });
      else if (refusal?.name === 'AuthRetryableFetchError' || isBusyAnswer(refusal?.status ?? 0)) answer(LINK_NOT_CHECKED);
      else answer(LINK_ENDED);
    }, (caught) => {
      console.warn('The reset link could not be opened.', caught);
      answer(LINK_NOT_CHECKED);
    }).finally(() => clearTimeout(slow));

    return () => { current = false; clearTimeout(slow); };
  }, [code, linkError]);

  async function handleUpdatePassword() {
    // Without a confirmed link this would change the password of whoever is signed in on the phone.
    if (!code || link.status !== 'confirmed') return;
    setError(null);
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    setSubmitting(true);
    try {
      const { error: updateError } = await supabase.auth.updateUser({ password });
      if (updateError) {
        if (isSessionEnded(updateError)) setChecked({ code, link: LINK_ENDED });
        else setError(updateError.message);
        return;
      }
    } catch (caught) {
      console.warn('Password update failed.', caught);
      setError('FinCoach could not finish changing your password on this phone. Make sure it has free storage space, then try again.');
      return;
    } finally {
      setSubmitting(false);
    }

    router.replace('/');
  }

  return (
    <ScrollView
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        flexGrow: 1,
        justifyContent: 'center',
        gap: spacing.lg,
        padding: spacing.lg,
        paddingTop: insets.top + spacing.lg,
        paddingBottom: insets.bottom + spacing.lg,
        backgroundColor: colors.background,
      }}>
      <AuthCard
        title={link.status === 'rejected' ? 'New reset link needed' : 'Set new password'}
        subtitle={link.message ?? (link.status === 'checking' ? 'Checking your reset link.' : 'Use a new password for this FinCoach account.')}>
        {link.status === 'rejected' ? null : (
          <>
            <TextField
              label="New password"
              onChangeText={setPassword}
              placeholder="Minimum 6 characters"
              secureTextEntry
              value={password}
            />
            <TextField
              label="Confirm new password"
              onChangeText={setConfirmPassword}
              placeholder="Repeat password"
              secureTextEntry
              value={confirmPassword}
            />
            <FormError message={error} />
            <AppButton label="Update password" loading={submitting || link.status === 'checking'} onPress={handleUpdatePassword} />
          </>
        )}
        {link.message ? (
          <AppButton
            label="Request new reset email"
            onPress={() => router.replace('/auth/forgot-password')}
            variant={link.status === 'rejected' ? 'primary' : 'secondary'}
          />
        ) : null}
      </AuthCard>
    </ScrollView>
  );
}
