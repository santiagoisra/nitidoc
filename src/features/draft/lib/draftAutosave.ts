/**
 * Continuous autosave of the in-progress scan (see `draftRepository.ts` for
 * why it exists).
 *
 * Subscribes to the scanner store and, shortly after the document changes,
 * writes ONLY what changed since the last successful write:
 *  - a full-size JPEG is written once, when it first appears — a raw capture
 *    turning into a page reuses its original by reference, so only the new
 *    warp is written;
 *  - metadata-only edits (filter, rotation, reorder, paper) rewrite a small row;
 *  - removed items are deleted.
 * The images are already compressed JPEG `Blob`s in memory, so the only extra
 * work per item is encoding its ~150px thumbnail, which is cached per bitmap.
 *
 * Writes are also flushed immediately when the page is hidden (`visibilitychange`
 * / `pagehide`): that is the last moment the app is reliably running before
 * Android may kill it in the background.
 *
 * Lifecycle of the stored draft:
 *  - written while the document has pages or captures and is not `done`;
 *  - cleared once it reaches `done` (by then "Listo" put it in the history) or
 *    becomes empty after having been saved (reset, everything deleted);
 *  - NEVER cleared merely because the app started on an empty document, so a
 *    draft left by a killed session survives until the user resumes or
 *    discards it — or starts scanning a new document, which replaces it.
 */

import { HISTORY } from '@/features/history/lib/historyConstants';
import { requestPersistenceOnce } from '@/features/history/lib/historyRepository';
import { clearDraft, draftBlobKey, writeDraft } from '@/features/draft/lib/draftRepository';
import { compressBitmapToJpeg } from '@/features/scanner/lib/pageResources';
import type { DocumentPage, DocumentSlice, RawCapture } from '@/features/scanner/store/documentSlice';
import type { DraftBlobRole, StoredDraftBlob, StoredDraftItem } from '@/shared/types/draft';

/** The part of the scanner state the draft is made of. */
export type DraftSource = Pick<DocumentSlice, 'documentId' | 'pages' | 'rawCaptures' | 'phase'>;

/** The slice of zustand's `StoreApi` this module needs (kept structural for tests). */
export interface DraftStoreApi {
  readonly getState: () => DraftSource;
  readonly subscribe: (listener: (state: DraftSource, prev: DraftSource) => void) => () => void;
}

export interface DraftAutosaveOptions {
  /** Quiet period before a change is written. Short: a kill can come any time. */
  readonly debounceMs?: number;
  readonly encodeThumbnail?: (bitmap: ImageBitmap) => Promise<Blob>;
  readonly now?: () => number;
  /** Fired after the first successful write (asks the browser not to evict storage). */
  readonly onFirstWrite?: () => void;
  /** Event source for the hide/pagehide flush. `null` disables it (tests). */
  readonly lifecycleTarget?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
}

export interface DraftAutosaver {
  /** Writes any pending change right now and resolves once it has settled. */
  readonly flush: () => Promise<void>;
  /**
   * Records a document that was just rebuilt FROM the stored draft as already
   * persisted, so resuming does not rewrite every image it just read back.
   * Call before loading it into the store.
   */
  readonly adopt: (doc: Pick<DraftSource, 'documentId' | 'pages' | 'rawCaptures'>) => void;
  /** Forgets what was persisted (after the stored draft was discarded). */
  readonly forget: () => void;
  readonly stop: () => void;
}

const DEFAULT_DEBOUNCE_MS = 400;

type DraftEntry = { readonly kind: 'page'; readonly item: DocumentPage } | { readonly kind: 'raw'; readonly item: RawCapture };

/** The full-size images an item is made of, by role. */
function blobsOf(entry: DraftEntry): Array<readonly [DraftBlobRole, Blob]> {
  if (entry.kind === 'raw') return [['original', entry.item.originalBlob]];
  const page = entry.item;
  if (page.originalBlob === page.warpedBlob) return [['warped', page.warpedBlob]];
  return [
    ['original', page.originalBlob],
    ['warped', page.warpedBlob],
  ];
}

function toItemRow(entry: DraftEntry, thumbnail: Blob): StoredDraftItem {
  if (entry.kind === 'raw') {
    const raw = entry.item;
    return {
      kind: 'raw',
      id: raw.id,
      thumbnail,
      originalWidth: raw.originalWidth,
      originalHeight: raw.originalHeight,
      paper: raw.paper,
      ...(raw.guideQuad ? { guideQuad: raw.guideQuad } : {}),
    };
  }
  const page = entry.item;
  return {
    kind: 'page',
    id: page.id,
    thumbnail,
    originalWidth: page.originalWidth,
    originalHeight: page.originalHeight,
    recipe: page.recipe,
    warpedWidth: page.warpedWidth,
    warpedHeight: page.warpedHeight,
    ...(page.needsReview === true ? { needsReview: true } : {}),
    ...(page.restoredFromHistory === true ? { restoredFromHistory: true } : {}),
    ...(page.originalBlob === page.warpedBlob ? { originalIsWarped: true } : {}),
  };
}

function hasContent(state: DraftSource): boolean {
  return state.pages.length + state.rawCaptures.length > 0;
}

export function createDraftAutosaver(store: DraftStoreApi, options: DraftAutosaveOptions = {}): DraftAutosaver {
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const encodeThumbnail =
    options.encodeThumbnail ?? ((bitmap: ImageBitmap) => compressBitmapToJpeg(bitmap, HISTORY.THUMBNAIL_QUALITY));
  const now = options.now ?? Date.now;
  const lifecycleTarget =
    options.lifecycleTarget === undefined ? (typeof window === 'undefined' ? null : window) : options.lifecycleTarget;

  /** The document whose draft is in storage, or null when this session has none there. */
  let persistedDocId: string | null = null;
  /** Item id -> the exact in-memory object last written (identity = "unchanged"). */
  let persistedItems = new Map<string, DocumentPage | RawCapture>();
  /** Blob key -> the exact Blob last written. */
  let persistedBlobs = new Map<string, Blob>();
  /** Thumbnails are immutable bitmaps; encode each one once. */
  let thumbCache = new WeakMap<ImageBitmap, Blob>();

  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let wroteOnce = false;
  let stopped = false;

  async function thumbnailFor(bitmap: ImageBitmap): Promise<Blob> {
    const cached = thumbCache.get(bitmap);
    if (cached) return cached;
    const encoded = await encodeThumbnail(bitmap);
    thumbCache.set(bitmap, encoded);
    return encoded;
  }

  async function syncOnce(state: DraftSource): Promise<void> {
    if (!hasContent(state) || state.phase === 'done') {
      if (persistedDocId === null) return;
      if (await clearDraft()) {
        persistedDocId = null;
        persistedItems = new Map();
        persistedBlobs = new Map();
      }
      return;
    }

    const replaceAll = persistedDocId !== state.documentId;
    const prevItems = replaceAll ? new Map<string, DocumentPage | RawCapture>() : persistedItems;
    const prevBlobs = replaceAll ? new Map<string, Blob>() : persistedBlobs;

    const entries: DraftEntry[] = [
      ...state.pages.map((item): DraftEntry => ({ kind: 'page', item })),
      ...state.rawCaptures.map((item): DraftEntry => ({ kind: 'raw', item })),
    ];

    const nextItems = new Map<string, DocumentPage | RawCapture>();
    const nextBlobs = new Map<string, Blob>();
    const putItems: StoredDraftItem[] = [];
    const putBlobs: StoredDraftBlob[] = [];

    for (const entry of entries) {
      const { id } = entry.item;
      const previous = prevItems.get(id);
      if (previous !== entry.item) {
        let thumbnail: Blob;
        try {
          thumbnail = await thumbnailFor(entry.item.thumbnail);
        } catch {
          // The bitmap was closed under us (the item was just replaced or
          // removed). Keep whatever row was stored for it, if any; the change
          // that closed it has already scheduled the next write.
          if (previous) {
            nextItems.set(id, previous);
            prevBlobs.forEach((blob, key) => {
              if (key.startsWith(`${id}:`)) nextBlobs.set(key, blob);
            });
          }
          continue;
        }
        putItems.push(toItemRow(entry, thumbnail));
      }
      nextItems.set(id, entry.item);
      blobsOf(entry).forEach(([role, blob]) => {
        const key = draftBlobKey(id, role);
        nextBlobs.set(key, blob);
        if (prevBlobs.get(key) !== blob) putBlobs.push({ key, blob });
      });
    }

    const deleteItemIds = [...prevItems.keys()].filter((id) => !nextItems.has(id));
    const deleteBlobKeys = [...prevBlobs.keys()].filter((key) => !nextBlobs.has(key));
    const first = entries.find((entry) => nextItems.has(entry.item.id));
    const cover = first ? thumbCache.get(first.item.thumbnail) : undefined;

    const committed = await writeDraft({
      meta: {
        key: 'current',
        documentId: state.documentId,
        phase: state.phase,
        updatedAt: now(),
        pageIds: state.pages.map((page) => page.id).filter((id) => nextItems.has(id)),
        rawIds: state.rawCaptures.map((raw) => raw.id).filter((id) => nextItems.has(id)),
        ...(cover ? { cover } : {}),
      },
      putItems,
      putBlobs,
      deleteItemIds,
      deleteBlobKeys,
      replaceAll,
    });
    if (!committed) return;

    persistedDocId = state.documentId;
    persistedItems = nextItems;
    persistedBlobs = nextBlobs;
    if (!wroteOnce) {
      wroteOnce = true;
      options.onFirstWrite?.();
    }
  }

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  async function flush(): Promise<void> {
    clearTimer();
    if (running) {
      await running;
    }
    if (!dirty || stopped) return;
    dirty = false;
    running = syncOnce(store.getState())
      .catch(() => {
        // Autosave is best-effort and must never surface as an unhandled
        // rejection; the next change retries.
      })
      .finally(() => {
        running = null;
      });
    await running;
  }

  function schedule(): void {
    dirty = true;
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, debounceMs);
  }

  const unsubscribe = store.subscribe((state, prev) => {
    if (
      state.pages !== prev.pages ||
      state.rawCaptures !== prev.rawCaptures ||
      state.phase !== prev.phase ||
      state.documentId !== prev.documentId
    ) {
      schedule();
    }
  });

  const onVisibilityChange = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') return;
    void flush();
  };
  const onPageHide = (): void => void flush();
  lifecycleTarget?.addEventListener('visibilitychange', onVisibilityChange);
  lifecycleTarget?.addEventListener('pagehide', onPageHide);

  return {
    flush,
    adopt: (doc) => {
      persistedDocId = doc.documentId;
      persistedItems = new Map();
      persistedBlobs = new Map();
      const entries: DraftEntry[] = [
        ...doc.pages.map((item): DraftEntry => ({ kind: 'page', item })),
        ...doc.rawCaptures.map((item): DraftEntry => ({ kind: 'raw', item })),
      ];
      entries.forEach((entry) => {
        persistedItems.set(entry.item.id, entry.item);
        blobsOf(entry).forEach(([role, blob]) => persistedBlobs.set(draftBlobKey(entry.item.id, role), blob));
      });
    },
    forget: () => {
      persistedDocId = null;
      persistedItems = new Map();
      persistedBlobs = new Map();
      thumbCache = new WeakMap();
    },
    stop: () => {
      stopped = true;
      clearTimer();
      unsubscribe();
      lifecycleTarget?.removeEventListener('visibilitychange', onVisibilityChange);
      lifecycleTarget?.removeEventListener('pagehide', onPageHide);
    },
  };
}

/** The app-wide instance, started once by `App`. */
let active: DraftAutosaver | null = null;

export function startDraftAutosave(store: DraftStoreApi): () => void {
  active?.stop();
  const saver = createDraftAutosaver(store, { onFirstWrite: () => void requestPersistenceOnce() });
  active = saver;
  return () => {
    saver.stop();
    if (active === saver) active = null;
  };
}

export function getDraftAutosaver(): DraftAutosaver | null {
  return active;
}
