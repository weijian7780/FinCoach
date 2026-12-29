import { ActivityIndicator, Pressable, View } from 'react-native';

import { CategoryIcon } from '@/components/categories/category-icon';
import type { Tracking } from '@/components/profile/use-profile-form';
import { AppText as Text } from '@/components/ui/app-text';
import { authColors, authFont } from '@/constants/auth-theme';

/** The categories to track, shared by Setup and Edit Profile. */
export function CategoryPicker({ tracking, disabled, onRetry, onToggle }: {
  tracking: Tracking;
  disabled: boolean;
  onRetry: () => void;
  onToggle: (id: number) => void;
}) {
  if (tracking.status === 'loading') {
    return <ActivityIndicator color={authColors.primary} style={{ alignSelf: 'flex-start', padding: 8 }} />;
  }
  if (tracking.status === 'failed') {
    return <LoadProblem message="Your categories could not be loaded, so they stay as they are." onRetry={onRetry} />;
  }
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {tracking.categories.map((category) => {
          const selected = tracking.chosen.includes(category.id);
          return (
            <Pressable
              key={category.id}
              disabled={disabled}
              onPress={() => onToggle(category.id)}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 6,
                paddingHorizontal: 14,
                paddingVertical: 9,
                borderRadius: 999,
                borderWidth: 1.5,
                borderColor: selected ? authColors.primary : 'transparent',
                backgroundColor: selected ? authColors.primaryFixed : authColors.surfaceContainer,
              }}>
              <CategoryIcon category={category} size={22} glyphSize={18} tintColor={selected ? authColors.primary : authColors.onSurfaceVariant} backgroundColor="transparent" />
              <Text style={{ fontSize: 13, fontFamily: authFont.semibold, color: selected ? authColors.primary : authColors.onSurfaceVariant }}>{category.name}</Text>
            </Pressable>
          );
        })}
      </View>
      <FieldNote text={tracking.note} />
    </View>
  );
}

/** What went wrong while loading, with a way to try again. */
export function LoadProblem({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <View style={{ gap: 8, alignItems: 'flex-start' }}>
      <Text style={errorStyle}>{message}</Text>
      <Pressable accessibilityRole="button" onPress={onRetry} hitSlop={8}>
        <Text style={{ fontSize: 14, fontFamily: authFont.semibold, color: authColors.primary }}>Retry</Text>
      </Pressable>
    </View>
  );
}

/** A problem with one answer, shown under it. */
export function FieldNote({ text }: { text?: string | null }) {
  return text ? <Text style={[errorStyle, { marginTop: 4 }]}>{text}</Text> : null;
}

const errorStyle = { fontSize: 13, fontFamily: authFont.regular, color: authColors.error } as const;
