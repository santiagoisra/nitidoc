/**
 * Boundary conversions between the in-memory document and the stored draft.
 * All the async work (thumbnail decode) happens here, outside any transaction
 * — the same split `historyMapper.ts` makes for the history.
 */

import { normalizeRecipe } from '@/features/scanner/lib/editRecipe';
import { decodeBlobToBitmap } from '@/features/scanner/lib/pageResources';
import type { DocumentPage, DocumentPhase, RawCapture } from '@/features/scanner/store/documentSlice';
import { draftBlobKey, type StoredDraft } from '@/features/draft/lib/draftRepository';
import type { StoredDraftItem } from '@/shared/types/draft';

/** A rebuilt, ready-to-load document. */
export interface RestoredDraft {
  readonly documentId: string;
  readonly phase: DocumentPhase;
  readonly pages: DocumentPage[];
  readonly rawCaptures: RawCapture[];
}

/**
 * The screen a resumed draft lands on.
 *
 * Pending raw captures always go back to the camera, never straight into
 * `processing`: if the batch step is what got the app killed (it is the most
 * memory-hungry moment), re-entering it on launch could kill it again. From
 * the camera the user sees the captures counted and taps "Siguiente" as usual.
 *
 * Without raw captures, `adjust` and `grid` reopen as they were; every other
 * phase lands on the grid, the one screen that can show any page set
 * (`editing-corners` needs a materialized active page, `done` a finished doc).
 */
export function resumePhaseFor(saved: DocumentPhase, pageCount: number, rawCount: number): DocumentPhase {
  if (rawCount > 0) return 'capturing';
  if (pageCount === 0) return 'welcome';
  return saved === 'adjust' ? 'adjust' : 'grid';
}

function rebuildRaw(row: StoredDraftItem & { kind: 'raw' }, original: Blob, thumbnail: ImageBitmap, order: number): RawCapture {
  return {
    id: row.id,
    order,
    originalBlob: original,
    thumbnail,
    originalWidth: row.originalWidth,
    originalHeight: row.originalHeight,
    paper: row.paper,
    ...(row.guideQuad ? { guideQuad: row.guideQuad } : {}),
  };
}

function rebuildPage(
  row: StoredDraftItem & { kind: 'page' },
  original: Blob,
  warped: Blob,
  thumbnail: ImageBitmap,
  order: number,
): DocumentPage {
  return {
    id: row.id,
    order,
    recipe: normalizeRecipe(row.recipe),
    thumbnail,
    originalBlob: original,
    warpedBlob: warped,
    originalWidth: row.originalWidth,
    originalHeight: row.originalHeight,
    warpedWidth: row.warpedWidth,
    warpedHeight: row.warpedHeight,
    ...(row.needsReview === true ? { needsReview: true } : {}),
    ...(row.restoredFromHistory === true ? { restoredFromHistory: true } : {}),
  };
}

/**
 * Rebuilds live pages and raw captures from a stored draft, in the stored
 * order. An item whose rows are missing or whose thumbnail no longer decodes
 * is skipped rather than failing the whole resume: recovering 9 pages out of
 * 10 is far better than recovering none.
 */
export async function toRestoredDraft(stored: StoredDraft): Promise<RestoredDraft> {
  const pages: DocumentPage[] = [];
  for (const id of stored.meta.pageIds) {
    const row = stored.items.get(id);
    if (row?.kind !== 'page') continue;
    const warped = stored.blobs.get(draftBlobKey(id, 'warped'));
    const original = row.originalIsWarped ? warped : stored.blobs.get(draftBlobKey(id, 'original'));
    if (!warped || !original) continue;
    try {
      const thumbnail = await decodeBlobToBitmap(row.thumbnail);
      pages.push(rebuildPage(row, original, warped, thumbnail, pages.length));
    } catch {
      // Unreadable thumbnail: drop this page, keep the rest.
    }
  }

  const rawCaptures: RawCapture[] = [];
  for (const id of stored.meta.rawIds) {
    const row = stored.items.get(id);
    if (row?.kind !== 'raw') continue;
    const original = stored.blobs.get(draftBlobKey(id, 'original'));
    if (!original) continue;
    try {
      const thumbnail = await decodeBlobToBitmap(row.thumbnail);
      rawCaptures.push(rebuildRaw(row, original, thumbnail, rawCaptures.length));
    } catch {
      // Same as above.
    }
  }

  return {
    documentId: stored.meta.documentId,
    phase: resumePhaseFor(stored.meta.phase, pages.length, rawCaptures.length),
    pages,
    rawCaptures,
  };
}
