/**
 * `useDraftResume` — offers back a scan that was in progress when the app was
 * killed (see `draftRepository.ts`).
 *
 * Only looks for one while `enabled` (the welcome screen with an EMPTY working
 * document): if the user merely backed out to the welcome screen mid-scan, the
 * document in memory IS the draft, and offering to "resume" it would be noise.
 */

import { useCallback, useEffect, useState } from 'react';
import { getDraftAutosaver } from '@/features/draft/lib/draftAutosave';
import { toRestoredDraft } from '@/features/draft/lib/draftMapper';
import { clearDraft, readDraft, readDraftSummary } from '@/features/draft/lib/draftRepository';
import { useScannerStore } from '@/features/scanner/store/scannerStore';
import type { DraftSummary } from '@/shared/types/draft';

export interface UseDraftResumeResult {
  /** The resumable draft, or null when there is none (or while checking). */
  readonly draft: DraftSummary | null;
  /** True while a resume is rebuilding the document. */
  readonly resuming: boolean;
  /** Loads the draft into the scanner. Resolves to whether anything was restored. */
  readonly resume: () => Promise<boolean>;
  /** Deletes the stored draft for good. */
  readonly discard: () => Promise<void>;
}

export function useDraftResume(enabled: boolean): UseDraftResumeResult {
  const restoreDraft = useScannerStore((state) => state.restoreDraft);
  const [draft, setDraft] = useState<DraftSummary | null>(null);
  const [resuming, setResuming] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setDraft(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      // A write from this very session may still be pending (e.g. the user
      // just reset the document); let it land so the card reflects storage.
      await getDraftAutosaver()?.flush();
      const summary = await readDraftSummary();
      if (!cancelled) setDraft(summary);
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  const resume = useCallback(async (): Promise<boolean> => {
    setResuming(true);
    try {
      const stored = await readDraft();
      if (!stored) {
        setDraft(null);
        return false;
      }
      const restored = await toRestoredDraft(stored);
      if (restored.pages.length + restored.rawCaptures.length === 0) {
        await clearDraft();
        setDraft(null);
        return false;
      }
      // Before the store update, so the autosave sees these exact objects as
      // already stored instead of writing every image straight back.
      getDraftAutosaver()?.adopt(restored);
      restoreDraft(restored);
      return true;
    } finally {
      setResuming(false);
    }
  }, [restoreDraft]);

  const discard = useCallback(async (): Promise<void> => {
    getDraftAutosaver()?.forget();
    // Hide the card only once the delete has COMMITTED: if the app is killed
    // in between, the draft must not come back after the user saw it go.
    await clearDraft();
    setDraft(null);
  }, []);

  return { draft, resuming, resume, discard };
}
