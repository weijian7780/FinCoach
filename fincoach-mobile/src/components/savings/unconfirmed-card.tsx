import { Pressable, View } from 'react-native';

import { AppText as Text } from '@/components/ui/app-text';
import { authColors, authFont } from '@/constants/auth-theme';

type Props = {
  title: string;
  /** What was sent. */
  entry?: string;
  body: string;
  /** Saved entries that may be the same one. */
  matches?: { id: number; entry: string; saved: string }[];
  /** The first one is the main one. */
  actions: { label: string; onPress: () => void }[];
  disabled?: boolean;
};

/** A savings change whose answer never came. It stays until a read proves how it ended, or the user
 * decides. */
export function UnconfirmedCard({ actions, body, disabled = false, entry, matches = [], title }: Props) {
  return (
    <View style={cardStyle}>
      <Text accessibilityRole="alert" style={titleStyle}>{title}</Text>
      {entry ? <Text style={entryStyle}>{entry}</Text> : null}
      <Text style={bodyStyle}>{body}</Text>
      {matches.map((match) => (
        <View key={match.id}>
          <Text style={entryStyle}>{match.entry}</Text>
          <Text style={bodyStyle}>{match.saved}</Text>
        </View>
      ))}
      {actions.map(({ label, onPress }, index) => (
        <Pressable key={label} accessibilityRole="button" disabled={disabled} onPress={onPress} style={[buttonStyle, index === 0 && mainButtonStyle, disabled && { opacity: 0.5 }]}>
          <Text style={[buttonTextStyle, index === 0 && { color: authColors.onPrimary }]}>{label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const cardStyle = { gap: 10, padding: 16, borderRadius: 18, backgroundColor: authColors.surfaceContainerLowest, borderWidth: 1, borderColor: authColors.primaryFixedDim } as const;
const titleStyle = { fontSize: 16, lineHeight: 21, fontFamily: authFont.bold, color: authColors.onSurface } as const;
const entryStyle = { fontSize: 14, lineHeight: 20, fontFamily: authFont.semibold, color: authColors.onSurface } as const;
const bodyStyle = { fontSize: 14, lineHeight: 20, fontFamily: authFont.regular, color: authColors.onSurfaceVariant } as const;
const buttonStyle = { minHeight: 46, paddingHorizontal: 16, paddingVertical: 8, borderRadius: 13, borderWidth: 1, borderColor: authColors.primary, alignItems: 'center', justifyContent: 'center' } as const;
const mainButtonStyle = { backgroundColor: authColors.primary } as const;
const buttonTextStyle = { textAlign: 'center', fontSize: 14, fontFamily: authFont.semibold, color: authColors.primary } as const;
