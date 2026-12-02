/**
 * Storage for the in-progress scan (the "draft").
 *
 * WHY THIS EXISTS: until a document was finished ("Listo" or a PDF export),
 * every capture and every processed page lived only in memory. On Android the
 * OS freely kills a backgrounded app (and Chrome discards backgrounded tabs) to
 * reclaim memory — and a scanner holding a dozen full-resolution photos is
 * exactly what gets killed first. Someone who scanned a whole document, put the
 * phone down and came back found nothing at all.
 *
 * The draft is written continuously by `draftAutosave.ts` and offered back on
 * the welcome screen. It shares the history's database (connection, upgrade
 * path, unavailable-storage handling) but is deliberately NOT part of the
 * history: no listing, budget or eviction reads these stores.
 *
 * Same transaction discipline as `historyRepository.ts`: every async step
 * (thumbnail encode/decode) happens before or after a transaction, never
 * inside one.
 *
 * Every function here is safe to call with IndexedDB unavailable: writes
 * resolve to `false`, reads to `null`.
 */

import { HISTORY } from '@/features/history/lib/historyConstants';
import { isHistoryAvailable, promisifyRequest, runTransaction } from '@/features/history/lib/historyDb';
import type {
  DraftBlobRole,
  DraftSummary,
  StoredDraftBlob,
  StoredDraftItem,
  StoredDraftMeta,
} from '@/shared/types/draft';

const DRAFT_STORES = [HISTORY.DRAFT_META_STORE, HISTORY.DRAFT_ITEMS_STORE, HISTORY.DRAFT_BLOBS_STORE] as const;

const META_KEY = 'current';

/** The blob store key for one of an item's full-size images. */
export function draftBlobKey(itemId: string, role: DraftBlobRole): string {
  return `${itemId}:${role}`;
}

/** One incremental write: exactly what changed since the last successful one. */
export interface DraftWrite {
  readonly meta: StoredDraftMeta;
  /** Item rows to insert or overwrite. */
  readonly putItems: readonly StoredDraftItem[];
  /** Blob rows to insert or overwrite. */
  readonly putBlobs: readonly StoredDraftBlob[];
  /** Items gone from the document; their rows AND both blob rows are removed. */
  readonly deleteItemIds: readonly string[];
  /** Blob rows to remove whose item stays (e.g. a page whose original became its warp). */
  readonly deleteBlobKeys: readonly string[];
  /** A different document replaced the stored one: wipe everything before writing. */
  readonly replaceAll: boolean;
}

/**
 * Applies one draft write in a single transaction, so a kill mid-write leaves
 * the previous consistent draft rather than a meta row pointing at missing
 * items. Resolves to whether it committed.
 */
export async function writeDraft(write: DraftWrite): Promise<boolean> {
  if (!isHistoryAvailable()) return false;
  try {
    await runTransaction(DRAFT_STORES, 'readwrite', (tx) => {
      const meta = tx.objectStore(HISTORY.DRAFT_META_STORE);
      const items = tx.objectStore(HISTORY.DRAFT_ITEMS_STORE);
      const blobs = tx.objectStore(HISTORY.DRAFT_BLOBS_STORE);
      if (write.replaceAll) {
        items.clear();
        blobs.clear();
      }
      write.deleteItemIds.forEach((id) => {
        items.delete(id);
        blobs.delete(draftBlobKey(id, 'original'));
        blobs.delete(draftBlobKey(id, 'warped'));
      });
      write.deleteBlobKeys.forEach((key) => blobs.delete(key));
      write.putBlobs.forEach((row) => blobs.put(row));
      write.putItems.forEach((row) => items.put(row));
      meta.put(write.meta);
    });
    return true;
  } catch {
    return false;
  }
}

/** Drops the draft entirely. Resolves to whether it committed. */
export async function clearDraft(): Promise<boolean> {
  if (!isHistoryAvailable()) return false;
  try {
    await runTransaction(DRAFT_STORES, 'readwrite', (tx) => {
      DRAFT_STORES.forEach((name) => tx.objectStore(name).clear());
    });
    return true;
  } catch {
    return false;
  }
}

async function readMeta(): Promise<StoredDraftMeta | null> {
  const meta = await runTransaction(HISTORY.DRAFT_META_STORE, 'readonly', (tx) =>
    promisifyRequest<StoredDraftMeta | undefined>(tx.objectStore(HISTORY.DRAFT_META_STORE).get(META_KEY)),
  );
  return meta ?? null;
}

/**
 * The cheap "is there something to resume?" read: the metadata row only, no
 * page image is deserialized.
 */
export async function readDraftSummary(): Promise<DraftSummary | null> {
  if (!isHistoryAvailable()) return null;
  try {
    const meta = await readMeta();
    if (!meta) return null;
    const itemCount = meta.pageIds.length + meta.rawIds.length;
    if (itemCount === 0) return null;
    return {
      documentId: meta.documentId,
      itemCount,
      updatedAt: meta.updatedAt,
      ...(meta.cover ? { cover: meta.cover } : {}),
    };
  } catch {
    return null;
  }
}

/** Everything needed to rebuild the document, still in its stored form. */
export interface StoredDraft {
  readonly meta: StoredDraftMeta;
  readonly items: ReadonlyMap<string, StoredDraftItem>;
  readonly blobs: ReadonlyMap<string, Blob>;
}

/** Reads the whole draft in one transaction, or `null` when there is none. */
export async function readDraft(): Promise<StoredDraft | null> {
  if (!isHistoryAvailable()) return null;
  try {
    const result = await runTransaction(DRAFT_STORES, 'readonly', (tx) =>
      Promise.all([
        promisifyRequest<StoredDraftMeta | undefined>(tx.objectStore(HISTORY.DRAFT_META_STORE).get(META_KEY)),
        promisifyRequest<StoredDraftItem[]>(tx.objectStore(HISTORY.DRAFT_ITEMS_STORE).getAll()),
        promisifyRequest<StoredDraftBlob[]>(tx.objectStore(HISTORY.DRAFT_BLOBS_STORE).getAll()),
      ]),
    );
    const [meta, items, blobs] = result;
    if (!meta) return null;
    return {
      meta,
      items: new Map(items.map((row) => [row.id, row] as const)),
      blobs: new Map(blobs.map((row) => [row.key, row.blob] as const)),
    };
  } catch {
    return null;
  }
}
