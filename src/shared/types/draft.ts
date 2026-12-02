/**
 * Persisted shapes for the in-progress scan ("draft") — the document the user
 * is still building, saved continuously so that the OS killing the app (or the
 * browser discarding the tab) while it sits in the background does not lose
 * the captures.
 *
 * Like `history.ts`, everything here crosses the IndexedDB boundary, so it is
 * restricted to plain JSON values and `Blob`s (no `ImageBitmap`: IndexedDB's
 * serialize-for-storage rejects it, so thumbnails are stored as small JPEGs).
 *
 * Unlike the history, a draft keeps `originalBlob`: an unfinished page may
 * still need its edges detected or re-cropped, and a raw capture is nothing
 * BUT its original.
 */

import type { DocumentPhase } from '@/features/scanner/store/documentSlice';
import type { Quad } from '@/shared/types/geometry';
import type { StoredEditRecipe } from '@/shared/types/history';
import type { PaperSelection } from '@/shared/types/paper';

/**
 * Fields every draft item carries, raw capture or processed page alike.
 *
 * The full-size JPEGs are NOT in this row: they live in their own store
 * (`StoredDraftBlob`) so that the frequent, metadata-only edits — a filter, a
 * rotation, a paper format, a raw capture turning into a page — rewrite a few
 * hundred bytes instead of every page's multi-megabyte image again.
 */
interface StoredDraftItemBase {
  /** The in-memory `RawCapture.id` / `DocumentPage.id`. A raw capture keeps its id when it becomes a page, so its row is simply overwritten. */
  readonly id: string;
  /** ~150px JPEG, decoded back to an `ImageBitmap` on resume. */
  readonly thumbnail: Blob;
  readonly originalWidth: number;
  readonly originalHeight: number;
}

/** A shot taken but not yet run through detect -> warp (`RawCapture`). */
export interface StoredDraftRaw extends StoredDraftItemBase {
  readonly kind: 'raw';
  readonly paper: PaperSelection;
  readonly guideQuad?: Quad;
}

/** A processed page (`DocumentPage`). */
export interface StoredDraftPage extends StoredDraftItemBase {
  readonly kind: 'page';
  readonly recipe: StoredEditRecipe;
  readonly warpedWidth: number;
  readonly warpedHeight: number;
  readonly needsReview?: boolean;
  readonly restoredFromHistory?: boolean;
  /**
   * True when `originalBlob` IS `warpedBlob` (a page reopened from the history,
   * which has no un-warped original). Only the warped blob is stored then,
   * instead of the same image twice.
   */
  readonly originalIsWarped?: boolean;
}

export type StoredDraftItem = StoredDraftRaw | StoredDraftPage;

/** Which of an item's full-size images a blob row holds. */
export type DraftBlobRole = 'original' | 'warped';

/** One full-size JPEG of one draft item, keyed `${itemId}:${role}`. */
export interface StoredDraftBlob {
  readonly key: string;
  readonly blob: Blob;
}

/**
 * The single row of the draft metadata store. There is only ever ONE draft —
 * the document currently on the scanner — so its key is a constant.
 */
export interface StoredDraftMeta {
  readonly key: 'current';
  /** `DocumentSlice.documentId`, kept so finishing a resumed draft updates the same history record. */
  readonly documentId: string;
  /** Where the user was, used to pick the screen a resume lands on. */
  readonly phase: DocumentPhase;
  readonly updatedAt: number;
  /** Processed pages, in document order. */
  readonly pageIds: readonly string[];
  /** Raw captures, in capture order. */
  readonly rawIds: readonly string[];
  /** First item's thumbnail, for the "continue your scan" card. */
  readonly cover?: Blob;
}

/** What the welcome screen needs to offer a resume, without touching any page blob. */
export interface DraftSummary {
  readonly documentId: string;
  readonly itemCount: number;
  readonly updatedAt: number;
  readonly cover?: Blob;
}
