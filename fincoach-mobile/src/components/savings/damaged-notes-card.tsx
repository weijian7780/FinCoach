import { UnconfirmedCard } from '@/components/savings/unconfirmed-card';
import type { useScreenDialog } from '@/components/savings/use-screen-dialog';
import { forgetDamaged } from '@/lib/savings-attempts';

type Props = {
  userId: string;
  openDialog: ReturnType<typeof useScreenDialog>;
  /** Only reads. */
  onCheck: () => void;
  onDecided: () => void;
  onFailed: (message: string) => void;
  disabled?: boolean;
};

/** The phone's list of unconfirmed savings changes has a part that cannot be read. It stays as it is
 * until the user has checked their savings and goes on without that part. */
export function DamagedNotesCard({ disabled, onCheck, onDecided, onFailed, openDialog, userId }: Props) {
  function confirm() {
    openDialog('Go on without it?', 'Check your goals and their history first. Your savings stay as they are. This phone only forgets the part it cannot read.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Go on', onPress: () => void forgetDamaged(userId).then(onDecided, () => onFailed('This phone could not store that. Check its free storage, then try again.')) },
    ]);
  }
  return (
    <UnconfirmedCard
      actions={[{ label: 'Check again', onPress: onCheck }, { label: 'I have checked', onPress: confirm }]}
      body="This phone writes down every savings change until it is confirmed, and a part of that list cannot be read. A change may be saved already although you were not told. Until you have checked, nothing can be added or changed."
      disabled={disabled}
      title="A savings change may be missing here"
    />
  );
}
