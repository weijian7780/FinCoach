import { MaterialIcons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { router } from 'expo-router';
import { useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { CategoryPicker, FieldNote, LoadProblem } from '@/components/profile/category-picker';
import { trackingProblem, useProfileForm } from '@/components/profile/use-profile-form';
import { useScreenAction, type ScreenAction } from '@/components/profile/use-screen-action';
import { AppText as Text, AppTextInput as TextInput } from '@/components/ui/app-text';
import { appDialog } from '@/components/ui/app-dialog';
import { ChipGroup } from '@/components/ui/chip-group';
import { authColors, authFont } from '@/constants/auth-theme';
import {
  COACHING_STYLE_OPTIONS,
  DEFAULT_UNIVERSITY,
  FINANCIAL_STATUS_OPTIONS,
  INCOME_SOURCE_OPTIONS,
  UNIVERSITY_OPTIONS,
  YEAR_OF_STUDY_OPTIONS,
} from '@/constants/profile-options';
import { useAuth } from '@/lib/auth-context';
import { currentSignIn } from '@/lib/export-files';
import { uploadAvatar } from '@/lib/profile';
import { ALLOWANCE_ERROR } from '@/lib/profile-form';
import { CHANGED_ELSEWHERE, NOT_CONFIRMED } from '@/lib/profile-save';
import { parseAllowance } from '@/lib/savings-domain';

type ImagePickerModule = typeof import('expo-image-picker');
type ImagePickerRuntime = Pick<ImagePickerModule, 'launchImageLibraryAsync' | 'requestMediaLibraryPermissionsAsync'>;

function resolveImagePickerModule(module: unknown): ImagePickerRuntime | null {
  const candidates = [module, (module as { default?: unknown })?.default];
  for (const candidate of candidates) {
    const picker = candidate as Partial<ImagePickerRuntime> | undefined;
    if (typeof picker?.launchImageLibraryAsync === 'function') {
      return picker as ImagePickerRuntime;
    }
  }
  return null;
}

async function loadImagePicker(): Promise<ImagePickerRuntime | null> {
  try {
    const module = await import('expo-image-picker');
    const imagePicker = resolveImagePickerModule(module);
    if (!imagePicker) {
      throw new Error('expo-image-picker loaded without launchImageLibraryAsync.');
    }
    return imagePicker;
  } catch (caught) {
    console.error('expo-image-picker native module is unavailable.', caught);
    appDialog.open(
      'Photo picker unavailable',
      'Rebuild and reinstall the development build so expo-image-picker is included in the native app.',
    );
    return null;
  }
}

function getInitials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'FC';
  const last = parts.length > 1 ? parts[parts.length - 1][0] : '';
  return (parts[0][0] + last).toUpperCase();
}

type EditAction = 'save' | 'record' | 'photo';
const PHOTO_NOT_SAVED = 'Your new picture was not saved.';

export default function EditProfileScreen() {
  const { session } = useAuth();
  // Another account gets a new screen, so nothing typed or still running carries over.
  return <EditProfileForm key={session?.user.id ?? 'signed-out'} />;
}

function EditProfileForm() {
  const insets = useSafeAreaInsets();
  const { updateProfile } = useAuth();
  const form = useProfileForm();
  const { answers, notes, tracking, unreadableAmount, userId } = form;
  const { busy, current, goBack, run } = useScreenAction<EditAction>();

  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [amountRefused, setAmountRefused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = busy === 'save' || busy === 'record';
  // The answers were saved, but the categories were not.
  const onlyAnswersSaved = useRef(false);

  /** Nothing typed after Save was tapped is taken, because that save would leave it out. */
  const whileEditable = (change: () => void) => {
    const action = current();
    if (action === null || action === 'photo') change();
  };
  const setAnswer: typeof form.setAnswer = (field, value) => whileEditable(() => form.setAnswer(field, value));

  const pickAvatar = () => run('photo', async (action) => {
    if (!userId) return;
    const imagePicker = await loadImagePicker();
    if (!imagePicker) return;

    let result: Awaited<ReturnType<ImagePickerRuntime['launchImageLibraryAsync']>>;
    try {
      if (typeof imagePicker.requestMediaLibraryPermissionsAsync === 'function') {
        const permission = await imagePicker.requestMediaLibraryPermissionsAsync();
        if (!permission.granted) {
          appDialog.open('Permission needed', 'Allow photo access to change your picture.');
          return;
        }
      }
      result = await imagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.7,
        base64: true,
      });
    } catch (caught) {
      console.error('Could not open image picker.', caught);
      appDialog.open('Photo picker unavailable', caught instanceof Error ? caught.message : 'Could not open the photo picker.');
      return;
    }

    const asset = result.assets?.[0];
    if (result.canceled || !asset?.base64 || !action.isOpen()) return;

    const ext = asset.uri.split('.').pop()?.toLowerCase() === 'png' ? 'png' : 'jpg';
    const signIn = currentSignIn();
    let problem: string | null = null;
    action.holdBack();
    setUploadingAvatar(true);
    try {
      const url = await uploadAvatar(userId, asset.base64, ext);
      if (action.isOpen()) {
        const updated = await updateProfile({ avatar_url: url }, {}, action.isOpen);
        if (!updated.ok) problem = updated.reason === 'abandoned' ? PHOTO_NOT_SAVED : updated.message;
      } else problem = PHOTO_NOT_SAVED;
    } catch (caught) {
      problem = caught instanceof Error ? caught.message : 'Could not upload the image.';
    } finally {
      setUploadingAvatar(false);
    }
    if (problem && currentSignIn() === signIn) appDialog.open('Upload failed', problem);
  });

  /** Saves the answers, then the categories. True when everything the user changed is saved. With
   * `exact`, only when the screen also shows exactly what is stored. */
  async function saveAll(action: ScreenAction, exact = false): Promise<boolean> {
    setError(null);
    if (!answers) return false;
    if (unreadableAmount) {
      setAmountRefused(true);
      setError('Check the monthly amount above.');
      return false;
    }
    if (form.needsReview) {
      form.markReviewed();
      setError(CHANGED_ELSEWHERE);
      return false;
    }

    action.holdBack();
    const signIn = currentSignIn();
    const saved = await form.saveAnswers(action.isOpen, { exact, again: onlyAnswersSaved.current });
    if (!saved.ok && 'abandoned' in saved) return false;
    let problem = saved.ok ? null : saved.message;
    if (saved.ok) {
      const status = await form.saveTracking(action.isOpen);
      onlyAnswersSaved.current = status !== 'saved' && (saved.sent || onlyAnswersSaved.current);
      if (status === 'abandoned' && !saved.sent) return false;
      if ((status === 'failed' || status === 'abandoned') && saved.sent) problem = 'Profile saved. Your category changes still need to be saved.';
      else if (status !== 'saved') problem = `${saved.sent ? 'Profile saved. ' : ''}${trackingProblem(status)}`;
    }
    if (!problem) return true;
    if (action.isOpen()) setError(problem);
    // Back works again on a stuck connection, so the user may have left before the save ended.
    else if (currentSignIn() === signIn) appDialog.open('Check your profile changes', problem);
    return false;
  }

  const save = () => run('save', async (action) => {
    if (await saveAll(action)) action.leave(() => router.back());
  });

  const recordMonthlyIncome = () => run('record', async (action) => {
    if (!canRecordIncome) return;
    if (form.hasUnsaved) {
      const confirmed = await appDialog.open('Save Preferences first?', 'Save your changes, then review the income amount and date. Money is recorded only when you save the income transaction.', [
        { text: 'Cancel', style: 'cancel' }, { text: 'Save & continue' },
      ]);
      if (!confirmed || !action.isOpen()) return;
    }
    // Also without changes: the draft is filled in from what is stored, which must be what the user saw.
    if (!(await saveAll(action, true))) return;
    if (form.hasUnsaved) {
      // Saving took time, in which the income may have been changed elsewhere.
      const unchanged = await form.isIncomeUnchanged();
      if (!action.isOpen()) return;
      if (!unchanged) {
        setError(unchanged === null ? NOT_CONFIRMED : CHANGED_ELSEWHERE);
        return;
      }
    }
    action.leave(() => router.push({ pathname: '/transactions/manage', params: { prefill: 'profile_income' } } as never));
  });

  const topPad = insets.top + 8;
  const monthlyAmount = parseAllowance(answers?.monthly_allowance ?? '');
  const canRecordIncome = tracking.status === 'ready' && busy === null && monthlyAmount != null && monthlyAmount > 0;
  const displayName = answers?.full_name.trim() || 'Student';
  const avatarUrl = form.profile?.avatar_url;

  return (
    <View style={{ flex: 1, backgroundColor: authColors.surface }}>
      {/* Indigo banner */}
      <View style={{ backgroundColor: authColors.primary, paddingTop: topPad, paddingHorizontal: 16, paddingBottom: 28 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 4 }}>
          <Pressable onPress={() => goBack(() => router.back())} hitSlop={8}>
            <MaterialIcons name="arrow-back" size={24} color="#fff" />
          </Pressable>
          <Text style={{ fontSize: 18, fontFamily: authFont.semibold, color: '#fff' }}>Edit Profile</Text>
        </View>

        <View style={{ alignItems: 'center', marginTop: 8 }}>
          <Pressable onPress={() => void pickAvatar()} disabled={busy !== null}>
            <View
              style={{
                width: 96,
                height: 96,
                borderRadius: 48,
                backgroundColor: authColors.primaryFixed,
                borderWidth: 3,
                borderColor: '#fff',
                alignItems: 'center',
                justifyContent: 'center',
                overflow: 'hidden',
              }}>
              {uploadingAvatar ? (
                <ActivityIndicator color={authColors.primary} />
              ) : avatarUrl ? (
                <Image source={{ uri: avatarUrl }} style={{ width: '100%', height: '100%' }} contentFit="cover" />
              ) : (
                <Text style={{ fontSize: 30, fontFamily: authFont.bold, color: authColors.primary }}>{getInitials(displayName)}</Text>
              )}
            </View>
            <View
              style={{
                position: 'absolute',
                right: -2,
                bottom: -2,
                width: 30,
                height: 30,
                borderRadius: 15,
                backgroundColor: '#fff',
                borderWidth: 2,
                borderColor: authColors.primary,
                alignItems: 'center',
                justifyContent: 'center',
              }}>
              <MaterialIcons name="edit" size={15} color={authColors.primary} />
            </View>
          </Pressable>
          <Text style={{ fontSize: 18, fontFamily: authFont.semibold, color: '#fff', marginTop: 10 }}>{displayName}</Text>
          <Text style={{ fontSize: 12, fontFamily: authFont.regular, color: '#c7c8f4', marginTop: 2 }}>{answers?.university ?? DEFAULT_UNIVERSITY}</Text>
        </View>
      </View>

      {!answers ? (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          {form.profileFailed ? (
            <LoadProblem message="Your profile could not be loaded. Check your connection and try again." onRetry={form.retryProfile} />
          ) : (
            <ActivityIndicator color={authColors.primary} />
          )}
        </View>
      ) : (
        <ScrollView
          keyboardShouldPersistTaps="handled"
          style={{ flex: 1, marginTop: -18 }}
          contentContainerStyle={{ backgroundColor: authColors.surface, borderTopLeftRadius: 22, borderTopRightRadius: 22, padding: 16, paddingBottom: insets.bottom + 32, gap: 22 }}>
          {/* Basic info */}
          <View>
            <SectionTitle>BASIC INFO</SectionTitle>
            <View style={cardStyle}>
              <Field label="Full Name">
                <TextInput style={fieldStyle} editable={!locked} value={answers.full_name} onChangeText={(value) => setAnswer('full_name', value)} placeholder="e.g. Alex Chen" placeholderTextColor={authColors.outline} autoCapitalize="words" />
                <FieldNote text={notes.full_name} />
              </Field>
              <View style={{ gap: 6, marginBottom: 12 }}>
                <Text style={labelStyle}>University</Text>
                <ChipGroup options={UNIVERSITY_OPTIONS} value={answers.university} disabled={locked} onSelect={(value) => setAnswer('university', value)} />
                <FieldNote text={notes.university} />
              </View>
              <View style={{ gap: 6, marginBottom: 4 }}>
                <Text style={labelStyle}>Year of Study</Text>
                <ChipGroup options={YEAR_OF_STUDY_OPTIONS} value={answers.year_of_study} disabled={locked} onSelect={(value) => setAnswer('year_of_study', value)} />
                <FieldNote text={notes.year_of_study} />
              </View>
            </View>
          </View>

          {/* Money source */}
          <View>
            <SectionTitle>MONTHLY MONEY SOURCE</SectionTitle>
            <View style={cardStyle}>
              <Field label="Expected Monthly Allowance / Income">
                <View style={{ position: 'relative', justifyContent: 'center' }}>
                  <Text style={prefixStyle}>RM</Text>
                  <TextInput style={[fieldStyle, { paddingLeft: 42 }]} editable={!locked} value={answers.monthly_allowance} onChangeText={(value) => setAnswer('monthly_allowance', value)} placeholder="1500" placeholderTextColor={authColors.outline} keyboardType="decimal-pad" />
                </View>
                <FieldNote text={amountRefused && unreadableAmount ? ALLOWANCE_ERROR : notes.monthly_allowance} />
              </Field>
              <Text style={[labelStyle, { marginBottom: 12 }]}>Used for planning. Record money received to include it in Reports.</Text>
              <View style={{ gap: 6 }}>
                <Text style={labelStyle}>Source Type</Text>
                <ChipGroup options={INCOME_SOURCE_OPTIONS} value={answers.income_source} disabled={locked} onSelect={(value) => setAnswer('income_source', value)} />
                <FieldNote text={notes.income_source} />
              </View>
              <Pressable accessibilityRole="button" disabled={!canRecordIncome} onPress={() => void recordMonthlyIncome()} style={{ marginTop: 14, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 10, backgroundColor: authColors.primaryFixed, opacity: canRecordIncome ? 1 : 0.5 }}>
                <Text style={{ color: authColors.primary, fontFamily: authFont.semibold, textAlign: 'center' }}>Record monthly income</Text>
              </Pressable>
              {monthlyAmount == null || monthlyAmount <= 0 ? <Text style={[labelStyle, { marginTop: 8 }]}>Enter a monthly amount greater than RM 0 to record income.</Text> : null}
            </View>
          </View>

          {/* Financial status */}
          <View>
            <SectionTitle>FINANCIAL STATUS</SectionTitle>
            <ChipGroup options={FINANCIAL_STATUS_OPTIONS} value={answers.financial_status} disabled={locked} onSelect={(value) => setAnswer('financial_status', value)} />
            <FieldNote text={notes.financial_status} />
          </View>

          {/* Tracking preferences */}
          <View>
            <SectionTitle>TRACKING PREFERENCES</SectionTitle>
            <Text style={[labelStyle, { marginBottom: 6 }]}>Categories to track</Text>
            <View style={{ marginBottom: 16 }}>
              <CategoryPicker tracking={tracking} disabled={locked} onRetry={form.retryTracking} onToggle={(id) => whileEditable(() => form.toggleCategory(id))} />
            </View>
            <Text style={[labelStyle, { marginBottom: 6 }]}>Preferred AI Coaching Style</Text>
            <ChipGroup options={COACHING_STYLE_OPTIONS} value={answers.coaching_style} disabled={locked} onSelect={(value) => setAnswer('coaching_style', value)} />
            <FieldNote text={notes.coaching_style} />
          </View>

          {error ? <Text style={{ fontSize: 14, fontFamily: authFont.regular, color: authColors.error }}>{error}</Text> : null}

          <Pressable
            disabled={busy !== null}
            onPress={() => void save()}
            style={({ pressed }) => [
              { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: authColors.primary, paddingVertical: 16, borderRadius: 14 },
              pressed && { opacity: 0.9 },
            ]}>
            {locked ? (
              <ActivityIndicator color={authColors.onPrimary} />
            ) : (
              <>
                <MaterialIcons name="check" size={20} color={authColors.onPrimary} />
                <Text style={{ fontSize: 15, fontFamily: authFont.semibold, color: authColors.onPrimary }}>Save Changes</Text>
              </>
            )}
          </Pressable>
        </ScrollView>
      )}
    </View>
  );
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <Text style={{ fontSize: 12, fontFamily: authFont.semibold, color: authColors.primary, letterSpacing: 0.3, marginBottom: 8, marginLeft: 2 }}>
      {children}
    </Text>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <View style={{ gap: 4, marginBottom: 12 }}>
      <Text style={labelStyle}>{label}</Text>
      {children}
    </View>
  );
}

const labelStyle = { fontSize: 12, fontFamily: authFont.semibold, color: authColors.onSurfaceVariant, marginLeft: 2 } as const;

const fieldStyle = {
  backgroundColor: authColors.surfaceContainerLowest,
  borderWidth: 1,
  borderColor: authColors.outlineVariant,
  borderRadius: 8,
  paddingHorizontal: 14,
  paddingVertical: 11,
  fontSize: 14,
  fontFamily: authFont.regular,
  color: authColors.onSurface,
} as const;

const prefixStyle = {
  position: 'absolute',
  left: 14,
  zIndex: 1,
  fontSize: 14,
  fontFamily: authFont.regular,
  color: authColors.outline,
} as const;

const cardStyle = {
  backgroundColor: authColors.surfaceContainerLowest,
  borderRadius: 12,
  borderWidth: 0.5,
  borderColor: authColors.outlineVariant,
  padding: 14,
} as const;
