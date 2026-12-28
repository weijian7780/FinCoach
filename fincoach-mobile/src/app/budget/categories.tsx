import { MaterialIcons } from '@expo/vector-icons';
import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { BUDGET_CATEGORY_COLORS, BUDGET_CATEGORY_ICONS, IconColorPicker } from '@/components/budget/icon-color-picker';
import { CategoryIcon } from '@/components/categories/category-icon';
import { AppText as Text, AppTextInput } from '@/components/ui/app-text';
import { appDialog } from '@/components/ui/app-dialog';
import { authColors, authFont } from '@/constants/auth-theme';
import { createCustomCategory, deleteCustomCategory, fetchBudgetCategories, updateCustomCategory } from '@/lib/budget';
import { budgetChanged, onBudgetChange } from '@/lib/budget-changes';
import { validateCustomCategory } from '@/lib/budget-domain';
import { useAuth } from '@/lib/auth-context';
import {
  base64ByteLength,
  CATEGORY_ICON_MAX_BYTES,
  categoryIconExtension,
} from '@/lib/category-icon-domain';
import {
  deleteCategoryIcon,
  uploadCategoryIcon,
} from '@/lib/category-icons';
import type { Category, CustomCategoryInput } from '@/lib/types';

type ImagePickerModule = typeof import('expo-image-picker');
type ImagePickerRuntime = Pick<ImagePickerModule, 'launchImageLibraryAsync' | 'requestMediaLibraryPermissionsAsync'>;
type PendingImage = {
  base64: string;
  extension: ReturnType<typeof categoryIconExtension>;
  uri: string;
};
type AppearanceMode = 'image' | 'material';

const initialForm = {
  name: '',
  icon: BUDGET_CATEGORY_ICONS[0] as string,
  iconImagePath: null as string | null,
  color: BUDGET_CATEGORY_COLORS[0],
};

async function loadImagePicker(): Promise<ImagePickerRuntime | null> {
  try {
    const module = await import('expo-image-picker');
    const candidates = [module, (module as { default?: unknown }).default];
    for (const candidate of candidates) {
      const picker = candidate as Partial<ImagePickerRuntime> | undefined;
      if (typeof picker?.launchImageLibraryAsync === 'function') return picker as ImagePickerRuntime;
    }
    throw new Error('The photo picker native module is unavailable.');
  } catch (error) {
    console.error('Could not load expo-image-picker.', error);
    appDialog.open(
      'Photo picker unavailable',
      'Rebuild and reinstall the development build so photo upload is included.',
    );
    return null;
  }
}

const LOAD_ERROR = 'Could not load your categories. Check your connection and try again.';

/** Supabase rejects with a plain object, not an Error. A code means the database answered and
 * refused; without one, the request may still have been saved. */
function databaseCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error ? String(error.code ?? '') : '';
}

function isSaved(category: Category, values: Partial<CustomCategoryInput>, owner: string) {
  return category.user_id === owner
    && (values.name === undefined || category.name === values.name)
    && (values.icon === undefined || category.icon === values.icon)
    && (values.color === undefined || category.color === values.color)
    && (values.icon_image_path === undefined || (category.icon_image_path ?? null) === values.icon_image_path);
}

/** Only what the user changed, so an edit from another phone is kept. A field that an unanswered try
 * already sent goes again, because that try may be stored. An icon and an image replace each other,
 * so they go together. */
function changedFields(before: Category, input: CustomCategoryInput, tries: Partial<CustomCategoryInput>[]): Partial<CustomCategoryInput> {
  const image = input.icon_image_path ?? null;
  const sent = (field: keyof CustomCategoryInput) => tries.some((values) => values[field] !== undefined);
  return {
    ...(sent('name') || input.name !== before.name ? { name: input.name } : null),
    ...(sent('color') || input.color !== before.color ? { color: input.color } : null),
    ...(sent('icon') || input.icon !== before.icon || image !== (before.icon_image_path ?? null) ? { icon: input.icon, icon_image_path: image } : null),
  };
}

function categoryError(error: unknown) {
  if (databaseCode(error) === '23505') return 'A custom category with this name already exists.';
  if (databaseCode(error) === '23503') return 'This category still has transactions. Move them to another category before deleting it.';
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (message.includes('duplicate') || message.includes('categories_user_name_unique')) return 'A custom category with this name already exists.';
  if (message.includes('category-icons') || message.includes('storage')) return 'Run the custom category icon migration in Supabase before uploading an image.';
  if (message.includes('categories') || message.includes('schema cache')) return 'Run the Budget migration in Supabase before managing categories.';
  return 'Could not save the category. Check your connection and try again.';
}

export default function ManageCategoriesScreen() {
  const insets = useSafeAreaInsets();
  const { session } = useAuth();
  const userId = session?.user.id;
  const [categories, setCategories] = useState<Category[]>([]);
  const [editing, setEditing] = useState<Category | null>(null);
  const [form, setForm] = useState(initialForm);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [pendingImage, setPendingImage] = useState<PendingImage | null>(null);
  const [appearanceMode, setAppearanceMode] = useState<AppearanceMode>('material');
  const [listLoaded, setListLoaded] = useState(false);
  // One change at a time: a save that finishes later must not clear the next edit.
  const submitting = useRef(false);
  // An image that was uploaded for a save that is not confirmed. A retry uses it again.
  const uploaded = useRef<{ image: PendingImage; path: string } | null>(null);

  // Tries to save this form that got no answer. One may be stored, so the next try takes them into account.
  const unconfirmed = useRef<Partial<CustomCategoryInput>[]>([]);
  // False once the user has left this screen.
  const onScreen = useRef(false);

  /** The saved list, or null when it cannot be read. */
  const readList = useCallback(async () => {
    try {
      const list = await fetchBudgetCategories(userId!);
      setCategories(list);
      setListLoaded(true);
      return list;
    } catch { return null; }
  }, [userId]);

  const load = useCallback(async () => {
    if (!userId) return;
    setLoading(true);
    setMessage(await readList() ? null : LOAD_ERROR);
    setLoading(false);
  }, [readList, userId]);

  useEffect(() => {
    const task = setTimeout(() => { void load(); }, 0);
    return () => clearTimeout(task);
  }, [load]);

  useFocusEffect(useCallback(() => {
    onScreen.current = true;
    // A change that was still being saved when the user left and came back.
    const stopListening = userId ? onBudgetChange(userId, () => { if (!submitting.current) void readList(); }) : undefined;
    return () => { onScreen.current = false; stopListening?.(); };
  }, [readList, userId]));

  /** Someone who already left this screen is told in a dialog. */
  function reportFailure(reason: string) {
    setMessage(reason);
    if (!onScreen.current) appDialog.open('Could not update the category', reason);
  }

  const systemCategories = categories.filter((category) => category.user_id == null);
  const customCategories = categories.filter((category) => category.user_id === userId);
  const hasPersonalImage = Boolean(pendingImage || form.iconImagePath);

  function beginEdit(category: Category) {
    if (submitting.current) return;
    unconfirmed.current = [];
    setEditing(category);
    setForm({
      name: category.name,
      icon: category.icon ?? initialForm.icon,
      iconImagePath: category.icon_image_path ?? null,
      color: category.color ?? initialForm.color,
    });
    setPendingImage(null);
    setAppearanceMode(category.icon_image_path ? 'image' : 'material');
    setErrors({});
    setMessage(null);
  }

  function resetForm() {
    unconfirmed.current = [];
    setEditing(null);
    setForm(initialForm);
    setPendingImage(null);
    setAppearanceMode('material');
    setErrors({});
  }

  async function pickPersonalImage() {
    const imagePicker = await loadImagePicker();
    if (!imagePicker) return;

    try {
      const permission = await imagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) {
        appDialog.open('Permission needed', 'Allow photo access to choose a category image.');
        return;
      }
      const result = await imagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.75,
        base64: true,
      });
      const asset = result.assets?.[0];
      if (result.canceled || !asset?.base64) return;

      const imageBytes = asset.fileSize ?? base64ByteLength(asset.base64);
      if (imageBytes > CATEGORY_ICON_MAX_BYTES) {
        appDialog.open('Image too large', 'Choose a JPG, PNG or WebP image smaller than 2 MB.');
        return;
      }
      setPendingImage({
        base64: asset.base64,
        extension: categoryIconExtension(asset.uri, asset.mimeType),
        uri: asset.uri,
      });
      setAppearanceMode('image');
      setMessage(null);
    } catch (error) {
      appDialog.open(
        'Could not choose image',
        error instanceof Error ? error.message : 'Try choosing another image.',
      );
    }
  }

  function chooseMaterialIcon(icon: string) {
    setAppearanceMode('material');
    setForm((current) => ({ ...current, icon }));
    setErrors((current) => ({ ...current, icon: '' }));
  }

  function removePersonalImage() {
    setPendingImage(null);
    setForm((current) => ({ ...current, iconImagePath: null }));
    setAppearanceMode('material');
    setErrors((current) => ({ ...current, icon: '' }));
  }

  async function save() {
    if (!userId || submitting.current) return;
    submitting.current = true;
    setSaving(true);
    setMessage(null);
    try {
      // The names must be known, or a second "Food" could be added.
      const tries = unconfirmed.current;
      const known = listLoaded && !tries.length ? categories : await readList();
      if (!known) { reportFailure(LOAD_ERROR); return; }
      // An earlier try that was stored after all is changed, not added a second time. Its uploaded image
      // proves which one it is. A name, icon and colour can also come from another phone, so without an
      // image only an unchanged form counts, and nothing in that category is overwritten.
      const newImage = appearanceMode === 'image' && pendingImage;
      const target = editing ?? known.find((category) => tries.some((input) => (input.icon_image_path
        ? category.icon_image_path === input.icon_image_path
        : !newImage && input.name === form.name.trim() && input.icon === form.icon && input.color === form.color
          && isSaved(category, input, userId)))) ?? null;
      const otherNames = known.filter((category) => category.id !== target?.id).map((category) => category.name);
      const nextErrors = validateCustomCategory(form, otherNames);
      if (Object.keys(nextErrors).length) {
        setErrors(nextErrors);
        if (!onScreen.current) reportFailure(Object.values(nextErrors)[0]);
        return;
      }
      const saved = await saveCategory(userId, target);
      budgetChanged(userId, null);
      // Shown from the saved row, so a failed reload cannot look like a failed save.
      setCategories((current) => [...current.filter((category) => category.id !== saved.id), saved]
        .sort((left, right) => left.name.localeCompare(right.name, 'en')));
      resetForm();
      if (target?.icon_image_path !== saved.icon_image_path) await removeUnusedImage(target?.icon_image_path);
    } catch (error) {
      reportFailure(categoryError(error));
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }

  /** Removes an image file only when the saved list shows that no category uses it. */
  async function removeUnusedImage(path: string | null | undefined) {
    if (!path) return;
    const list = await readList();
    if (!list || list.some((category) => category.icon_image_path === path)) return;
    await deleteCategoryIcon(path).catch((error) => {
      console.warn('The unused category image could not be removed.', error);
    });
  }

  async function saveCategory(owner: string, target: Category | null): Promise<Category> {
    let iconImagePath = appearanceMode === 'image' ? form.iconImagePath : null;
    if (appearanceMode === 'image' && pendingImage) {
      if (uploaded.current?.image !== pendingImage) {
        uploaded.current = { image: pendingImage, path: await uploadCategoryIcon(owner, pendingImage.base64, pendingImage.extension) };
      }
      iconImagePath = uploaded.current.path;
    }
    const input = {
      name: form.name.trim(),
      icon: form.icon,
      icon_image_path: iconImagePath,
      color: form.color,
    };
    const changes = target ? changedFields(target, input, unconfirmed.current) : input;
    try {
      const saved = target ? await updateCustomCategory(target.id, owner, changes) : await createCustomCategory(owner, input);
      uploaded.current = null;
      return saved;
    } catch (error) {
      if (databaseCode(error)) {
        // Refused, so this save does not use the new image.
        const newImage = uploaded.current?.path;
        uploaded.current = null;
        await removeUnusedImage(newImage);
        throw error;
      }
      // No answer, so look whether it is stored. If that cannot be seen either, the next try checks again.
      const saved = (await readList())?.find((category) => (!target || category.id === target.id) && isSaved(category, changes, owner));
      if (saved) { uploaded.current = null; return saved; }
      // A new category is looked up by its whole form, an edit only by what it changed.
      unconfirmed.current.push(editing ? changes : input);
      throw error;
    }
  }

  function confirmDelete(category: Category) {
    if (!userId || category.user_id !== userId || submitting.current) return;
    appDialog.open('Delete custom category?', `Delete ${category.name} and its category limits?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => {
          if (submitting.current) return;
          submitting.current = true;
          setSaving(true);
          setMessage(null);
          deleteCustomCategory(category.id, userId)
            .then(async () => {
              budgetChanged(userId, null);
              setCategories((current) => current.filter((item) => item.id !== category.id));
              if (editing?.id === category.id) resetForm();
              await removeUnusedImage(category.icon_image_path);
            })
            .catch((error) => reportFailure(categoryError(error)))
            .finally(() => { submitting.current = false; setSaving(false); });
        },
      },
    ]);
  }

  return (
    <View style={{ flex: 1, backgroundColor: authColors.surface }}>
      <View style={{ paddingTop: insets.top + 10, paddingHorizontal: 20, paddingBottom: 12, flexDirection: 'row', alignItems: 'center', gap: 12 }}><Pressable accessibilityLabel="Go back" accessibilityRole="button" onPress={() => router.back()} style={iconButton}><MaterialIcons name="arrow-back" size={24} color={authColors.onSurface} /></Pressable><View style={{ flex: 1 }}><Text selectable style={{ fontFamily: authFont.bold, fontSize: 22, color: authColors.onSurface }}>Manage Categories</Text><Text selectable style={{ fontFamily: authFont.regular, fontSize: 13, color: authColors.onSurfaceVariant }}>Personalise how you track spending.</Text></View></View>

      {loading && categories.length === 0 ? <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 10 }}><ActivityIndicator color={authColors.primary} /><Text>Loading…</Text></View> : (
        <ScrollView pointerEvents={saving ? 'none' : 'auto'} keyboardShouldPersistTaps="handled" contentInsetAdjustmentBehavior="automatic" contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 8, paddingBottom: insets.bottom + 40, gap: 22 }}>
          {message ? <Text selectable accessibilityRole="alert" style={errorBox}>{message}</Text> : null}

          <View style={sectionCard}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
              {appearanceMode === 'image' && !hasPersonalImage
                ? <View style={emptyHeaderPreview}><MaterialIcons name="add-photo-alternate" size={21} color={authColors.primary} /></View>
                : <CategoryIcon category={{ color: form.color, icon: form.icon, icon_image_path: appearanceMode === 'image' ? form.iconImagePath : null }} imageUri={appearanceMode === 'image' ? pendingImage?.uri : null} size={40} glyphSize={21} />}
              <View style={{ flex: 1 }}><Text style={sectionTitle}>{editing ? `Edit ${editing.name}` : 'Add custom category'}</Text><Text selectable style={helperText}>Choose a name, icon or image, and colour.</Text></View>
            </View>
            <View style={{ gap: 6 }}><Text style={fieldLabel}>Category name</Text><AppTextInput accessibilityLabel="Category name" editable={!saving} maxLength={50} value={form.name} onChangeText={(name) => { setForm((current) => ({ ...current, name })); setErrors((current) => ({ ...current, name: '' })); }} placeholder="e.g. Groceries" placeholderTextColor={authColors.outline} style={[textInput, errors.name ? { borderColor: authColors.error } : null]} />{errors.name ? <Text selectable style={fieldError}>{errors.name}</Text> : null}</View>

            <View style={{ gap: 8 }}>
              <Text style={fieldLabel}>Category appearance</Text>
              <Text selectable style={helperText}>Choose one way to identify this category.</Text>
              <View accessibilityRole="radiogroup" style={appearanceSegment}>
                <Pressable
                  accessibilityLabel="Use a Material icon"
                  accessibilityRole="radio"
                  accessibilityState={{ checked: appearanceMode === 'material' }}
                  disabled={saving}
                  onPress={() => setAppearanceMode('material')}
                  style={({ pressed }) => [appearanceSegmentOption, appearanceMode === 'material' && appearanceSegmentOptionSelected, { opacity: saving ? 0.45 : pressed ? 0.65 : 1 }]}
                >
                  <MaterialIcons name="apps" size={21} color={appearanceMode === 'material' ? authColors.primary : authColors.onSurfaceVariant} />
                  <Text style={[appearanceSegmentText, appearanceMode === 'material' && appearanceSegmentTextSelected]}>Material icon</Text>
                </Pressable>
                <Pressable
                  accessibilityLabel="Use a personal image"
                  accessibilityRole="radio"
                  accessibilityState={{ checked: appearanceMode === 'image' }}
                  disabled={saving}
                  onPress={() => setAppearanceMode('image')}
                  style={({ pressed }) => [appearanceSegmentOption, appearanceMode === 'image' && appearanceSegmentOptionSelected, { opacity: saving ? 0.45 : pressed ? 0.65 : 1 }]}
                >
                  <MaterialIcons name="image" size={21} color={appearanceMode === 'image' ? authColors.primary : authColors.onSurfaceVariant} />
                  <Text style={[appearanceSegmentText, appearanceMode === 'image' && appearanceSegmentTextSelected]}>Personal image</Text>
                </Pressable>
              </View>
            </View>

            {appearanceMode === 'material' ? (
              <>
                <IconColorPicker icon={form.icon} color={form.color} onIconChange={chooseMaterialIcon} onColorChange={(color) => { setForm((current) => ({ ...current, color })); setErrors((current) => ({ ...current, color: '' })); }} />
                {errors.icon ? <Text selectable style={fieldError}>{errors.icon}</Text> : null}{errors.color ? <Text selectable style={fieldError}>{errors.color}</Text> : null}
              </>
            ) : (
              <View style={personalImagePanel}>
                {hasPersonalImage
                  ? <CategoryIcon category={{ color: form.color, icon: form.icon, icon_image_path: form.iconImagePath }} imageUri={pendingImage?.uri} size={112} glyphSize={54} />
                  : <View style={emptyImagePreview}><MaterialIcons name="add-photo-alternate" size={44} color={authColors.primary} /></View>}
                <Text selectable style={personalImageStatus}>{hasPersonalImage ? 'Personal image selected' : 'No image selected'}</Text>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 10 }}>
                  <Pressable accessibilityLabel={hasPersonalImage ? 'Change personal category image' : 'Upload personal category image'} accessibilityRole="button" disabled={saving} onPress={() => void pickPersonalImage()} style={({ pressed }) => [secondaryActionButton, { opacity: saving ? 0.45 : pressed ? 0.65 : 1 }]}><MaterialIcons name="add-photo-alternate" size={19} color={authColors.primary} /><Text style={secondaryButtonText}>{hasPersonalImage ? 'Change image' : 'Upload image'}</Text></Pressable>
                  {hasPersonalImage ? <Pressable accessibilityLabel="Remove personal category image" accessibilityRole="button" disabled={saving} onPress={removePersonalImage} style={({ pressed }) => [removeImageButton, { opacity: saving ? 0.45 : pressed ? 0.65 : 1 }]}><MaterialIcons name="delete-outline" size={19} color={authColors.primary} /><Text style={secondaryButtonText}>Remove</Text></Pressable> : null}
                </View>
                <Text selectable style={[helperText, { textAlign: 'center' }]}>JPG, PNG or WebP, maximum 2 MB.</Text>
              </View>
            )}

            <View style={{ flexDirection: 'row', gap: 10 }}>{editing ? <Pressable disabled={saving} onPress={resetForm} style={[secondaryButton, { flex: 1 }]}><Text style={secondaryButtonText}>Cancel</Text></Pressable> : null}<Pressable disabled={saving} onPress={() => void save()} style={[primaryButton, { flex: 1 }, saving && { opacity: 0.55 }]}>{saving ? <ActivityIndicator color={authColors.onPrimary} /> : <MaterialIcons name={editing ? 'save' : 'add'} size={20} color={authColors.onPrimary} />}<Text style={primaryButtonText}>{editing ? 'Save changes' : 'Add category'}</Text></Pressable></View>
          </View>

          <View style={{ gap: 10 }}><Text style={sectionTitle}>System categories</Text><Text selectable style={helperText}>Ready to use in every budget.</Text><View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>{systemCategories.map((category) => <CategoryChip key={category.id} category={category} />)}</View></View>

          <View style={{ gap: 10 }}><Text style={sectionTitle}>Your custom categories</Text>{customCategories.length === 0 ? <View style={[sectionCard, { alignItems: 'center' }]}><MaterialIcons name="category" size={26} color={authColors.outline} /><Text selectable style={helperText}>No custom categories yet.</Text></View> : customCategories.map((category) => <CategoryRow key={category.id} category={category} onEdit={() => beginEdit(category)} onDelete={() => confirmDelete(category)} />)}</View>
        </ScrollView>
      )}
    </View>
  );
}

function CategoryChip({ category }: { category: Category }) {
  const color = category.color ?? authColors.primary;
  return <View style={categoryChip}><CategoryIcon category={category} size={25} glyphSize={15} tintColor={color} /><Text selectable style={{ fontFamily: authFont.semibold, fontSize: 14, color: authColors.onSurface }}>{category.name}</Text></View>;
}

function CategoryRow({ category, onDelete, onEdit }: { category: Category; onDelete?: () => void; onEdit?: () => void }) {
  return <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: authColors.surfaceContainerLowest, borderRadius: 15, padding: 12 }}><CategoryIcon category={category} size={42} glyphSize={22} /><Text selectable style={{ flex: 1, fontFamily: authFont.semibold, fontSize: 15, color: authColors.onSurface }}>{category.name}</Text>{onEdit ? <Pressable accessibilityLabel={`Edit ${category.name}`} onPress={onEdit} style={smallButton}><MaterialIcons name="edit" size={19} color={authColors.primary} /></Pressable> : <MaterialIcons name="lock-outline" size={19} color={authColors.outline} />}{onDelete ? <Pressable accessibilityLabel={`Delete ${category.name}`} onPress={onDelete} style={smallButton}><MaterialIcons name="delete-outline" size={19} color={authColors.error} /></Pressable> : null}</View>;
}

const iconButton = { width: 40, height: 40, borderRadius: 12, alignItems: 'center', justifyContent: 'center', backgroundColor: authColors.surfaceContainerLow } as const;
const smallButton = { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center', backgroundColor: authColors.surfaceContainerLow } as const;
const categoryChip = { minHeight: 42, flexDirection: 'row', alignItems: 'center', gap: 7, paddingHorizontal: 13, borderRadius: 999, backgroundColor: authColors.surfaceContainerHigh } as const;
const sectionCard = { gap: 14, padding: 16, borderRadius: 16, backgroundColor: authColors.surfaceContainerLowest, boxShadow: '0 4px 12px rgba(27, 27, 35, 0.06)' } as const;
const sectionTitle = { fontFamily: authFont.bold, fontSize: 18, color: authColors.onSurface } as const;
const helperText = { fontFamily: authFont.regular, fontSize: 13, lineHeight: 18, color: authColors.onSurfaceVariant } as const;
const fieldLabel = { fontFamily: authFont.semibold, fontSize: 14, color: authColors.onSurface } as const;
const fieldError = { fontFamily: authFont.regular, fontSize: 12, color: authColors.error } as const;
const textInput = { minHeight: 48, borderWidth: 1, borderColor: authColors.outlineVariant, borderRadius: 12, backgroundColor: authColors.surfaceContainerLowest, paddingHorizontal: 14, fontFamily: authFont.regular, fontSize: 16, color: authColors.onSurface } as const;
const errorBox = { padding: 12, borderRadius: 12, backgroundColor: '#FFDAD6', fontFamily: authFont.regular, fontSize: 13, color: authColors.error } as const;
const emptyHeaderPreview = { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', backgroundColor: authColors.primaryFixed } as const;
const appearanceSegment = { minHeight: 54, flexDirection: 'row', borderWidth: 1, borderColor: authColors.outlineVariant, borderRadius: 12, overflow: 'hidden', backgroundColor: authColors.surfaceContainerLowest } as const;
const appearanceSegmentOption = { flex: 1, minHeight: 52, paddingHorizontal: 10, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, backgroundColor: authColors.surfaceContainerLowest } as const;
const appearanceSegmentOptionSelected = { borderWidth: 1.5, borderColor: authColors.primary, borderRadius: 11, backgroundColor: authColors.primaryFixed } as const;
const appearanceSegmentText = { flexShrink: 1, fontFamily: authFont.semibold, fontSize: 14, color: authColors.onSurfaceVariant } as const;
const appearanceSegmentTextSelected = { color: authColors.primary } as const;
const personalImagePanel = { alignItems: 'center', gap: 12, paddingVertical: 8 } as const;
const emptyImagePreview = { width: 112, height: 112, borderRadius: 56, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: authColors.primaryFixedDim, backgroundColor: authColors.primaryFixed } as const;
const personalImageStatus = { fontFamily: authFont.semibold, fontSize: 15, color: authColors.onSurface } as const;
const primaryButton = { minHeight: 48, borderRadius: 12, backgroundColor: authColors.primary, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingHorizontal: 14, boxShadow: '0 4px 12px rgba(70, 72, 212, 0.20)' } as const;
const primaryButtonText = { fontFamily: authFont.semibold, fontSize: 14, color: authColors.onPrimary } as const;
const secondaryButton = { minHeight: 48, borderRadius: 12, backgroundColor: authColors.primaryFixed, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 14 } as const;
const secondaryActionButton = { minHeight: 44, borderRadius: 12, backgroundColor: authColors.primaryFixed, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, paddingHorizontal: 12 } as const;
const removeImageButton = { minHeight: 44, borderRadius: 12, borderWidth: 1, borderColor: authColors.primary, backgroundColor: authColors.surfaceContainerLowest, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, paddingHorizontal: 12 } as const;
const secondaryButtonText = { fontFamily: authFont.semibold, fontSize: 14, color: authColors.primary } as const;
