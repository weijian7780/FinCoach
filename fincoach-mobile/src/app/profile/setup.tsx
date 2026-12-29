import { MaterialIcons } from '@expo/vector-icons';
import { router } from 'expo-router';
import { useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StatusBar, View } from 'react-native';

import { CategoryPicker, FieldNote, LoadProblem } from '@/components/profile/category-picker';
import { trackingProblem, useProfileForm } from '@/components/profile/use-profile-form';
import { useScreenAction } from '@/components/profile/use-screen-action';
import { appDialog } from '@/components/ui/app-dialog';
import { AppText as Text, AppTextInput as TextInput } from '@/components/ui/app-text';
import { ChipGroup } from '@/components/ui/chip-group';
import { authColors, authFont } from '@/constants/auth-theme';
import {
  COACHING_STYLE_OPTIONS,
  FINANCIAL_STATUS_OPTIONS,
  INCOME_SOURCE_OPTIONS,
  UNIVERSITY_OPTIONS,
  YEAR_OF_STUDY_OPTIONS,
} from '@/constants/profile-options';
import { useAuth } from '@/lib/auth-context';
import { ALLOWANCE_ERROR, type ProfileField } from '@/lib/profile-form';
import { CHANGED_ELSEWHERE, NOT_CONFIRMED, type ProfileSaveResult } from '@/lib/profile-save';

const TOTAL_STEPS = 4;

const STEP_META = [
  { icon: 'person-add', title: 'About you', subtitle: 'Tell us who you are to personalise your experience.' },
  { icon: 'account-balance-wallet', title: 'Your money', subtitle: 'How much you get each month and where it comes from.' },
  { icon: 'insights', title: 'Your situation', subtitle: 'How would you describe your finances right now?' },
  { icon: 'tune', title: 'Preferences', subtitle: 'Pick what to track and how you want the AI coach to talk to you.' },
] as const;

/** The step on which each answer is given. */
const STEP_OF: Record<ProfileField, number> = {
  full_name: 0, university: 0, year_of_study: 0, monthly_allowance: 1, income_source: 1, financial_status: 2, coaching_style: 3,
};

export default function ProfileSetupScreen() {
  const { session } = useAuth();
  // Another account gets a new screen, so nothing typed or still running carries over.
  return <ProfileSetupForm key={session?.user.id ?? 'signed-out'} />;
}

function ProfileSetupForm() {
  const { updateProfile } = useAuth();
  const form = useProfileForm();
  const { answers, notes, tracking, unreadableAmount } = form;
  const { busy, current, run } = useScreenAction<'finish' | 'skip'>();

  const [step, setStep] = useState(0);
  const [amountRefused, setAmountRefused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = busy !== null;
  // What an earlier Get Started saved, or may have saved, although setup was not finished.
  const kept = useRef<{ categories?: 'saved' | 'unsure'; answers?: 'unsure' }>({});

  /** Nothing typed after Get Started was tapped is taken, because that save would leave it out. */
  const whileEditable = (change: () => void) => { if (current() === null) change(); };
  const setAnswer: typeof form.setAnswer = (field, value) => whileEditable(() => form.setAnswer(field, value));

  function showFirst(fields: ProfileField[]) {
    if (fields.length) setStep(Math.min(...fields.map((field) => STEP_OF[field])));
  }

  /** The categories are saved first, so setup is never finished without them. */
  const finish = () => run('finish', async (action) => {
    setError(null);
    if (!answers) return;
    if (unreadableAmount) {
      setAmountRefused(true);
      showFirst(['monthly_allowance']);
      return;
    }
    if (tracking.status !== 'ready') {
      setError('Your categories are not loaded yet. Try again in a moment, or skip for now.');
      return;
    }
    if (form.needsReview) {
      form.markReviewed();
      showFirst(Object.keys(notes) as ProfileField[]);
      setError(CHANGED_ELSEWHERE);
      return;
    }

    action.holdBack();
    const hadCategories = form.hasUnsavedTracking;
    const status = await form.saveTracking(action.isOpen, kept.current.categories !== undefined);
    if (status === 'abandoned') return;
    if (status !== 'saved') {
      if (status === 'unconfirmed' && hadCategories) kept.current.categories = 'unsure';
      setError(trackingProblem(status));
      return;
    }
    if (hadCategories) kept.current.categories = 'saved';

    const result = await form.saveAnswers(action.isOpen, { also: { onboarding_completed: true } });
    if (result.ok) {
      action.leave(() => router.replace('/(app)'));
      return;
    }
    if ('abandoned' in result) return;
    kept.current.answers = result.unsure ? 'unsure' : undefined;
    showFirst(result.check);
    setError(kept.current.categories === 'saved'
      ? `Your category choices are saved, but setup is not finished. ${result.message}`
      : result.message);
  });

  /** What Skip leaves behind after a Get Started that only half worked. */
  function keptNotice() {
    const { categories, answers: savedAnswers } = kept.current;
    if (!categories && !savedAnswers) return null;
    return [
      categories === 'saved' ? 'The category choices are already saved.' : categories ? 'The category choices may already be saved.' : '',
      savedAnswers ? 'Your answers may already be saved.' : 'Your answers will not be saved.',
    ].filter(Boolean).join(' ');
  }

  // "Skip for now" must NOT re-save the pre-filled form (that would re-commit data the
  // user just reset). It only marks onboarding done and leaves every field as-is.
  const skip = () => run('skip', async (action) => {
    setError(null);
    const notice = keptNotice();
    if (notice) {
      const confirmed = await appDialog.open('Skip the rest of setup?', notice, [
        { text: 'Cancel', style: 'cancel' }, { text: 'Skip for now' },
      ]);
      if (!confirmed || !action.isOpen()) return;
    }
    action.holdBack();
    const result = await updateProfile({ onboarding_completed: true }, {}, action.isOpen).catch((): ProfileSaveResult => ({ ok: false, message: NOT_CONFIRMED }));
    if (result.ok) action.leave(() => router.replace('/(app)'));
    else if (result.reason !== 'abandoned') setError(result.message);
  });

  function handleNext() {
    if (!answers || current() !== null) return;
    // The amount is typed on this step, so an unreadable one is stopped here, beside its field.
    if (step === STEP_OF.monthly_allowance && unreadableAmount) {
      setAmountRefused(true);
      return;
    }
    if (step === TOTAL_STEPS - 1) {
      void finish();
      return;
    }
    setError(null);
    setStep(step + 1);
  }

  const topPad = (Platform.OS === 'android' ? (StatusBar.currentHeight ?? 24) : 47) + 8;
  const meta = STEP_META[step];

  return (
    <View style={{ flex: 1, backgroundColor: authColors.surface, paddingTop: topPad }}>
      {/* Progress + back */}
      <View style={{ paddingHorizontal: 20, paddingBottom: 8, gap: 16 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          {step > 0 ? (
            <Pressable disabled={submitting} onPress={() => whileEditable(() => { setError(null); setStep(step - 1); })} hitSlop={8}>
              <MaterialIcons name="arrow-back" size={24} color={authColors.onSurfaceVariant} />
            </Pressable>
          ) : null}
          <View style={{ flex: 1, height: 8, borderRadius: 999, backgroundColor: authColors.surfaceContainerHigh, overflow: 'hidden' }}>
            <View style={{ height: '100%', width: `${((step + 1) / TOTAL_STEPS) * 100}%`, backgroundColor: authColors.primary, borderRadius: 999 }} />
          </View>
          <Text style={{ fontSize: 12, fontFamily: authFont.semibold, color: authColors.primary }}>{step + 1}/{TOTAL_STEPS}</Text>
        </View>
      </View>

      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 8, paddingBottom: 24, gap: 24 }}>
        {/* Header */}
        <View style={{ gap: 8, marginTop: 8 }}>
          <View style={{ width: 48, height: 48, borderRadius: 999, backgroundColor: authColors.primaryFixed, alignItems: 'center', justifyContent: 'center', marginBottom: 8 }}>
            <MaterialIcons name={meta.icon} size={26} color={authColors.primary} />
          </View>
          <Text style={{ fontSize: 26, lineHeight: 32, fontFamily: authFont.bold, color: authColors.onSurface }}>{meta.title}</Text>
          <Text style={{ fontSize: 16, lineHeight: 24, fontFamily: authFont.regular, color: authColors.onSurfaceVariant }}>{meta.subtitle}</Text>
        </View>

        {!answers ? (
          form.profileFailed
            ? <LoadProblem message="Your profile could not be loaded. Check your connection and try again." onRetry={form.retryProfile} />
            : <ActivityIndicator color={authColors.primary} />
        ) : null}

        {/* Step 1: basic info */}
        {answers && step === 0 ? (
          <View style={{ gap: 16 }}>
            <Field label="Full Name">
              <TextInput style={fieldStyle} editable={!submitting} value={answers.full_name} onChangeText={(value) => setAnswer('full_name', value)} placeholder="e.g. Alex Chen" placeholderTextColor={authColors.outline} autoCapitalize="words" />
              <FieldNote text={notes.full_name} />
            </Field>
            <Field label="University">
              <ChipGroup options={UNIVERSITY_OPTIONS} value={answers.university} disabled={submitting} onSelect={(value) => setAnswer('university', value)} />
              <FieldNote text={notes.university} />
            </Field>
            <Field label="Year of Study">
              <ChipGroup options={YEAR_OF_STUDY_OPTIONS} value={answers.year_of_study} disabled={submitting} onSelect={(value) => setAnswer('year_of_study', value)} />
              <FieldNote text={notes.year_of_study} />
            </Field>
          </View>
        ) : null}

        {/* Step 2: money source */}
        {answers && step === 1 ? (
          <View style={{ gap: 16 }}>
            <Field label="Expected Monthly Allowance / Income (RM)">
              <View style={{ position: 'relative', justifyContent: 'center' }}>
                <Text style={{ position: 'absolute', left: 16, zIndex: 1, fontSize: 16, fontFamily: authFont.regular, color: authColors.outline }}>RM</Text>
                <TextInput style={[fieldStyle, { paddingLeft: 44 }]} editable={!submitting} value={answers.monthly_allowance} onChangeText={(value) => setAnswer('monthly_allowance', value)} placeholder="1500" placeholderTextColor={authColors.outline} keyboardType="decimal-pad" />
              </View>
              <FieldNote text={amountRefused && unreadableAmount ? ALLOWANCE_ERROR : notes.monthly_allowance} />
            </Field>
            <Text style={{ fontSize: 12, fontFamily: authFont.regular, color: authColors.onSurfaceVariant }}>Used for planning. Record money received to include it in Reports.</Text>
            <Field label="Source Type">
              <ChipGroup options={INCOME_SOURCE_OPTIONS} value={answers.income_source} disabled={submitting} onSelect={(value) => setAnswer('income_source', value)} />
              <FieldNote text={notes.income_source} />
            </Field>
          </View>
        ) : null}

        {/* Step 3: financial status */}
        {answers && step === 2 ? (
          <View style={{ gap: 6 }}>
            <ChipGroup options={FINANCIAL_STATUS_OPTIONS} value={answers.financial_status} disabled={submitting} onSelect={(value) => setAnswer('financial_status', value)} />
            <FieldNote text={notes.financial_status} />
          </View>
        ) : null}

        {/* Step 4: tracking preferences */}
        {answers && step === 3 ? (
          <View style={{ gap: 20 }}>
            <Field label="Categories to track">
              <CategoryPicker tracking={tracking} disabled={submitting} onRetry={form.retryTracking} onToggle={(id) => whileEditable(() => form.toggleCategory(id))} />
            </Field>
            <Field label="Preferred AI Coaching Style">
              <ChipGroup options={COACHING_STYLE_OPTIONS} value={answers.coaching_style} disabled={submitting} onSelect={(value) => setAnswer('coaching_style', value)} />
              <FieldNote text={notes.coaching_style} />
            </Field>
          </View>
        ) : null}

        {error ? <Text style={{ fontSize: 14, fontFamily: authFont.regular, color: authColors.error }}>{error}</Text> : null}
      </ScrollView>

      {/* Action */}
      <View style={{ paddingHorizontal: 20, paddingBottom: 24, paddingTop: 8 }}>
        <Pressable
          disabled={submitting || !answers}
          onPress={handleNext}
          style={({ pressed }) => [
            { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: authColors.primary, paddingVertical: 16, borderRadius: 16 },
            pressed && { opacity: 0.9 },
          ]}>
          {submitting ? (
            <ActivityIndicator color={authColors.onPrimary} />
          ) : (
            <>
              <Text style={{ fontSize: 16, fontFamily: authFont.semibold, color: authColors.onPrimary }}>
                {step === TOTAL_STEPS - 1 ? 'Get Started' : 'Continue'}
              </Text>
              <MaterialIcons name="arrow-forward" size={20} color={authColors.onPrimary} />
            </>
          )}
        </Pressable>
        <View style={{ alignItems: 'center', marginTop: 12 }}>
          <Pressable disabled={submitting} onPress={() => void skip()} hitSlop={8}>
            <Text style={{ fontSize: 14, fontFamily: authFont.semibold, color: authColors.primary }}>Skip for now</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ fontSize: 14, fontFamily: authFont.semibold, color: authColors.onSurface, marginLeft: 4 }}>{label}</Text>
      {children}
    </View>
  );
}

const fieldStyle = {
  backgroundColor: authColors.surfaceContainerLowest,
  borderWidth: 1,
  borderColor: authColors.outlineVariant,
  borderRadius: 8,
  paddingHorizontal: 16,
  paddingVertical: 12,
  fontSize: 16,
  fontFamily: authFont.regular,
  color: authColors.onSurface,
} as const;
