/**
 * In-progress draft autosave (draftAutosave.ts / draftRepository.ts /
 * draftMapper.ts).
 *
 * Runs the REAL scanner store and the REAL IndexedDB schema (`fake-indexeddb`),
 * so the transaction boundaries, the upgrade path and the incremental diffing
 * are exercised, not mocked. Only the canvas-bound thumbnail encode/decode is
 * stubbed (happy-dom has no rasterizer), exactly like historyRepository.test.ts.
 *
 * The scenario under test is the bug report: pages scanned, app killed in the
 * background, nothing left on return. "Killed" here means: drop the store and
 * the cached DB connection, then rebuild only from what is in IndexedDB.
 *
 * Blob CONTENTS are not asserted here: under happy-dom, `fake-indexeddb`'s
 * structured clone does not round-trip a `Blob`'s bytes. That part is proven
 * against real Chromium IndexedDB in tests/e2e/draftResume.spec.ts.
 */

import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/features/scanner/lib/pageResources', () => ({
  compressBitmapToJpeg: vi.fn(async () => Promise.resolve(new Blob([new Uint8Array(10)]))),
  decodeBlobToBitmap: vi.fn(async () => Promise.resolve({ width: 10, height: 10, close: vi.fn() })),
}));

import { HISTORY } from '@/features/history/lib/historyConstants';
import { resetHistoryDbForTests, runTransaction, promisifyRequest } from '@/features/history/lib/historyDb';
import { createDraftAutosaver, type DraftAutosaver } from '@/features/draft/lib/draftAutosave';
import { toRestoredDraft, resumePhaseFor } from '@/features/draft/lib/draftMapper';
import { clearDraft, readDraft, readDraftSummary } from '@/features/draft/lib/draftRepository';
import { createInitialRecipe } from '@/features/scanner/lib/editRecipe';
import { capturePaperSelection } from '@/features/scanner/lib/paperFormats';
import type { DocumentPage, RawCapture } from '@/features/scanner/store/documentSlice';
import { scannerStoreInitialState, useScannerStore } from '@/features/scanner/store/scannerStore';
import type { Quad } from '@/shared/types/geometry';
import type { StoredDraftBlob } from '@/shared/types/draft';

const CORNERS: Quad = [
  { x: 0, y: 0 },
  { x: 100, y: 0 },
  { x: 100, y: 100 },
  { x: 0, y: 100 },
];

function fakeBitmap(): ImageBitmap {
  return { width: 10, height: 10, close: vi.fn() } as unknown as ImageBitmap;
}

function fakeRaw(id: string, order = 0): RawCapture {
  return {
    id,
    order,
    originalBlob: new Blob([new Uint8Array(500)]),
    thumbnail: fakeBitmap(),
    originalWidth: 200,
    originalHeight: 300,
    paper: capturePaperSelection('a4'),
  };
}

/** A page made from `raw` exactly the way `useBatchProcess` does it: same id, original reused by reference. */
function pageFromRaw(raw: RawCapture, order = 0): DocumentPage {
  return {
    id: raw.id,
    order,
    recipe: createInitialRecipe(CORNERS, 'unknown'),
    thumbnail: fakeBitmap(),
    originalBlob: raw.originalBlob,
    warpedBlob: new Blob([new Uint8Array(300)]),
    originalWidth: raw.originalWidth,
    originalHeight: raw.originalHeight,
    warpedWidth: 100,
    warpedHeight: 150,
  };
}

async function allBlobRows(): Promise<StoredDraftBlob[]> {
  return runTransaction(HISTORY.DRAFT_BLOBS_STORE, 'readonly', (tx) =>
    promisifyRequest<StoredDraftBlob[]>(tx.objectStore(HISTORY.DRAFT_BLOBS_STORE).getAll()),
  );
}

let saver: DraftAutosaver;
let encode: ReturnType<typeof vi.fn>;

function startSaver(): DraftAutosaver {
  encode = vi.fn(async () => Promise.resolve(new Blob([new Uint8Array(10)])));
  saver = createDraftAutosaver(useScannerStore, {
    debounceMs: 10_000, // tests flush explicitly
    encodeThumbnail: encode,
    lifecycleTarget: null,
    now: () => 42,
  });
  return saver;
}

/** Simulates the OS killing the app: memory gone, only IndexedDB survives. */
function killApp(): void {
  saver.stop();
  useScannerStore.setState({ ...scannerStoreInitialState, documentId: 'fresh-boot-id' });
  resetHistoryDbForTests();
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  resetHistoryDbForTests();
  useScannerStore.setState({ ...scannerStoreInitialState, documentId: 'doc-1' });
  startSaver();
});

afterEach(() => {
  saver.stop();
});

describe('draft autosave', () => {
  it('raw captures taken before "Siguiente" survive the app being killed', async () => {
    const store = useScannerStore.getState();
    store.setPhase('capturing');
    store.addRawCapture(fakeRaw('a', 0));
    store.addRawCapture(fakeRaw('b', 1));
    store.addRawCapture(fakeRaw('c', 2));
    await saver.flush();

    killApp();

    const summary = await readDraftSummary();
    expect(summary).toMatchObject({ documentId: 'doc-1', itemCount: 3, updatedAt: 42 });
    expect(summary?.cover).toBeDefined();

    const stored = await readDraft();
    expect(stored).not.toBeNull();
    const restored = await toRestoredDraft(stored!);
    expect(restored.documentId).toBe('doc-1');
    expect(restored.phase).toBe('capturing');
    expect(restored.rawCaptures.map((raw) => raw.id)).toEqual(['a', 'b', 'c']);
    expect(restored.rawCaptures[0]?.originalBlob).toBeDefined();
    expect(restored.rawCaptures[0]?.paper.id).toBe('a4');
    expect(restored.pages).toHaveLength(0);
  });

  it('processed pages (with their recipes) survive, in document order', async () => {
    const rawA = fakeRaw('a', 0);
    const rawB = fakeRaw('b', 1);
    const store = useScannerStore.getState();
    store.addPage(pageFromRaw(rawA, 0));
    store.addPage(pageFromRaw(rawB, 1));
    store.setPhase('grid');
    store.reorderPages(['b', 'a']);
    const recipe = { ...createInitialRecipe(CORNERS, 'unknown'), rotation: 90 as const };
    store.updateRecipe('a', recipe);
    await saver.flush();

    killApp();

    const restored = await toRestoredDraft((await readDraft())!);
    expect(restored.phase).toBe('grid');
    expect(restored.pages.map((page) => page.id)).toEqual(['b', 'a']);
    expect(restored.pages.map((page) => page.order)).toEqual([0, 1]);
    expect(restored.pages[1]?.recipe.rotation).toBe(90);
    expect(restored.pages[1]?.originalBlob).toBeDefined();
    expect(restored.pages[1]?.warpedBlob).toBeDefined();
    expect(restored.pages[1]?.originalBlob).not.toBe(restored.pages[1]?.warpedBlob);
  });

  it('writes each full-size image once: a raw turning into a page only adds its warp', async () => {
    const raw = fakeRaw('a');
    const store = useScannerStore.getState();
    store.addRawCapture(raw);
    await saver.flush();
    expect((await allBlobRows()).map((row) => row.key)).toEqual(['a:original']);

    // The batch step: page added, raw removed — same id, same original Blob.
    store.addPage(pageFromRaw(raw));
    store.removeRawCapture('a');
    await saver.flush();
    expect((await allBlobRows()).map((row) => row.key).sort()).toEqual(['a:original', 'a:warped']);

    // A metadata-only edit re-encodes nothing (same thumbnail bitmap).
    const encodesBefore = encode.mock.calls.length;
    store.applyFilterToAll({ ...useScannerStore.getState().pages[0]!.recipe.filter, contrast: 1.4 });
    await saver.flush();
    expect(encode.mock.calls.length).toBe(encodesBefore);
  });

  it('deleting a page removes its rows', async () => {
    const store = useScannerStore.getState();
    store.addPage(pageFromRaw(fakeRaw('a', 0), 0));
    store.addPage(pageFromRaw(fakeRaw('b', 1), 1));
    await saver.flush();

    store.deletePage('a');
    await saver.flush();

    const stored = await readDraft();
    expect(stored?.meta.pageIds).toEqual(['b']);
    expect([...(stored?.items.keys() ?? [])]).toEqual(['b']);
    expect((await allBlobRows()).every((row) => row.key.startsWith('b:'))).toBe(true);
  });

  it('clears the draft once the document is finished ("done" means it is in the history)', async () => {
    const store = useScannerStore.getState();
    store.addPage(pageFromRaw(fakeRaw('a')));
    await saver.flush();
    expect(await readDraftSummary()).not.toBeNull();

    store.setPhase('done');
    await saver.flush();
    expect(await readDraftSummary()).toBeNull();
    expect(await allBlobRows()).toHaveLength(0);
  });

  it('clears the draft when the user starts over (resetDocument)', async () => {
    const store = useScannerStore.getState();
    store.addRawCapture(fakeRaw('a'));
    await saver.flush();

    store.resetDocument();
    await saver.flush();
    expect(await readDraftSummary()).toBeNull();
  });

  it('does NOT clear a previous session\'s draft just because the app started empty', async () => {
    useScannerStore.getState().addRawCapture(fakeRaw('a'));
    await saver.flush();
    killApp();
    startSaver();

    // A fresh launch: tapping "Escanear" and backing out again changes the
    // phase but adds nothing. The old draft must still be there.
    useScannerStore.getState().setPhase('capturing');
    useScannerStore.getState().setPhase('welcome');
    await saver.flush();
    expect((await readDraftSummary())?.itemCount).toBe(1);
  });

  it('a new document with content replaces an older draft entirely', async () => {
    useScannerStore.getState().addRawCapture(fakeRaw('old'));
    await saver.flush();
    killApp();
    startSaver();

    useScannerStore.getState().addRawCapture(fakeRaw('new'));
    await saver.flush();

    const stored = await readDraft();
    expect(stored?.meta.documentId).toBe('fresh-boot-id');
    expect([...(stored?.items.keys() ?? [])]).toEqual(['new']);
    expect((await allBlobRows()).map((row) => row.key)).toEqual(['new:original']);
  });

  it('resuming does not rewrite the images it just read back', async () => {
    useScannerStore.getState().addRawCapture(fakeRaw('a'));
    await saver.flush();
    killApp();
    startSaver();

    const restored = await toRestoredDraft((await readDraft())!);
    saver.adopt(restored);
    useScannerStore.getState().restoreDraft(restored);
    await saver.flush();

    expect(encode).not.toHaveBeenCalled();
    expect(useScannerStore.getState().phase).toBe('capturing');
    expect(useScannerStore.getState().documentId).toBe('doc-1');
    expect(useScannerStore.getState().rawCaptures).toHaveLength(1);
  });

  it('clearDraft leaves nothing behind', async () => {
    useScannerStore.getState().addRawCapture(fakeRaw('a'));
    await saver.flush();
    await clearDraft();
    expect(await readDraft()).toBeNull();
    expect(await allBlobRows()).toHaveLength(0);
  });
});

describe('resumePhaseFor', () => {
  it('sends pending raw captures back to the camera, never straight into processing', () => {
    expect(resumePhaseFor('processing', 2, 3)).toBe('capturing');
    expect(resumePhaseFor('capturing', 0, 3)).toBe('capturing');
  });

  it('reopens adjust or grid, and lands every other phase on the grid', () => {
    expect(resumePhaseFor('adjust', 2, 0)).toBe('adjust');
    expect(resumePhaseFor('grid', 2, 0)).toBe('grid');
    expect(resumePhaseFor('editing-corners', 2, 0)).toBe('grid');
    expect(resumePhaseFor('capturing', 2, 0)).toBe('grid');
  });
});

describe('database upgrade', () => {
  it('upgrading a v1 history database keeps every saved scan and adds the draft stores', async () => {
    // A user on the previous release: history database at version 1, one scan in it.
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(HISTORY.DB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore(HISTORY.DOCUMENTS_STORE, { keyPath: 'id' }).createIndex(HISTORY.INDEX_CREATED_AT, 'createdAt');
        db.createObjectStore(HISTORY.PAGES_STORE, { keyPath: ['docId', 'order'] });
      };
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction(HISTORY.DOCUMENTS_STORE, 'readwrite');
        tx.objectStore(HISTORY.DOCUMENTS_STORE).put({ id: 'old-scan', title: 'Old', createdAt: 1, lastOpenedAt: 1, pageCount: 1, sizeBytes: 1, pinned: false });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      request.onerror = () => reject(request.error);
    });
    resetHistoryDbForTests();

    const { listDocuments } = await import('@/features/history/lib/historyRepository');
    expect(await readDraftSummary()).toBeNull();
    expect((await listDocuments()).map((doc) => doc.id)).toEqual(['old-scan']);

    useScannerStore.getState().addRawCapture(fakeRaw('a'));
    await saver.flush();
    expect((await readDraftSummary())?.itemCount).toBe(1);
  });
});
