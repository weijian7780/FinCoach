import * as Crypto from 'expo-crypto';
import { fetch } from 'expo/fetch';
import { File } from 'expo-file-system';

import { fincoachApiUrl } from '@/lib/env';
import { buildReceiptUploadForm } from '@/lib/receipt-upload';
import type { ReceiptExtractionDraft, TransactionWithCategory } from '@/lib/types';

export type ReceiptImageDraft = {
  uri: string;
  fileName: string;
  mimeType: string;
  width?: number;
  height?: number;
  originalUri?: string;
  originalMimeType?: string;
  transforms?: Array<{ kind: 'rotate'; degrees: number } | { kind: 'crop'; originX: number; originY: number; width: number; height: number }>;
};

type ReceiptDraft = {
  id: string;
  /** The account that made the scan. No other account may open it. */
  userId: string;
  /** Set when the scan started from Edit: saving updates this transaction. */
  replacesId: string | null;
  /** The version of that transaction the user was looking at when they chose Scan. */
  version: string | null;
  /** Recognises this photo when it is picked again. */
  photo: string | null;
  /** Names the stored photo. A cropped or rotated copy gets a new name. */
  imageId: string;
  uploading: boolean;
  /** Set by the save: whether its write was sent, or may no longer be sent. */
  sent?: boolean;
  cancelled?: boolean;
  uploadedPath: string | null;
  /** The edited transaction as it was before this receipt replaced it. */
  previous?: TransactionWithCategory;
  image: ReceiptImageDraft;
  extraction: ReceiptExtractionDraft;
};

const SCAN_TIMEOUT_MS = 120_000;

let currentDraft: ReceiptDraft | null = null;

/** The phone gives a photo a new file name each time it is picked, so it is recognised by its
 * contents. A cropped or rotated copy counts as the photo it was made from. */
export function photoFingerprint(image: ReceiptImageDraft) {
  const uri = image.originalUri ?? image.uri;
  try { return new File(uri).md5 || uri; }
  catch { return uri; }
}

type DraftOrigin = {
  photo?: string | null;
  /** The ID of an earlier save of this photo whose result the user has not seen. */
  earlierId?: string | null;
  /** The transaction being edited, in the version the user was looking at. */
  replacesId?: string | null;
  version?: string | null;
};

/** Every scan gets its own draft and photo file. A photo whose earlier save was not seen keeps
 * the ID of that save, so the database can store only one of them. */
export function setReceiptDraft(userId: string, image: ReceiptImageDraft, extraction: ReceiptExtractionDraft, { photo = null, earlierId = null, replacesId = null, version = null }: DraftOrigin = {}) {
  const id = earlierId ?? Crypto.randomUUID();
  currentDraft = { id, imageId: earlierId ? Crypto.randomUUID() : id, userId, photo, replacesId, version, uploading: false, uploadedPath: null, image, extraction };
}

export function getReceiptDraft(userId: string | undefined) {
  return userId && currentDraft?.userId === userId ? currentDraft : null;
}

/** Clears only the named draft, so an old save cannot remove a newer scan. */
export function clearReceiptDraft(draftId: string) {
  if (currentDraft?.id === draftId) currentDraft = null;
}

const isTextList = (value: unknown) => value == null || (Array.isArray(value) && value.every((entry) => typeof entry === 'string'));

function isReceiptItem(item: unknown) {
  if (!item || typeof item !== 'object') return false;
  const { description, amount, confidence, modifiers } = item as Record<string, unknown>;
  return typeof description === 'string' && typeof amount === 'number' && Number.isFinite(amount)
    && (confidence == null || typeof confidence === 'number') && isTextList(modifiers);
}

/** Every part that Review reads must have the right shape before Review may open. */
function isReceiptExtraction(payload: unknown): payload is ReceiptExtractionDraft {
  if (!payload || typeof payload !== 'object') return false;
  const fields = payload as Record<string, unknown>;
  return ['merchant', 'transactionDate', 'totalAmount', 'suggestedCategory'].every((name) => typeof fields[name] === 'string')
    && Array.isArray(fields.items) && fields.items.every(isReceiptItem) && isTextList(fields.reviewWarnings);
}

export async function extractReceipt(image: ReceiptImageDraft, accessToken: string, controller = new AbortController()) {
  if (!fincoachApiUrl) throw new Error('Set EXPO_PUBLIC_FINCOACH_API_URL to the FastAPI server address.');
  // File implements Blob and is supported by Expo's native multipart encoder.
  const form = buildReceiptUploadForm(new File(image.uri));
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, SCAN_TIMEOUT_MS);
  try {
    const response = await fetch(`${fincoachApiUrl}/receipts/extract`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
      body: form,
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => null) as unknown;
    if (response.ok && isReceiptExtraction(payload)) return payload;
    const detail = !response.ok && payload && typeof payload === 'object' && 'detail' in payload ? payload.detail : null;
    throw new Error(typeof detail === 'string' && detail ? detail : 'Receipt extraction failed.');
  } catch (caught) {
    throw timedOut ? new Error('Receipt extraction failed.') : caught;
  } finally {
    clearTimeout(timer);
  }
}
