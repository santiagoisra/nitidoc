/**
 * The welcome screen's "you have an unfinished scan" card (see
 * `useDraftResume`). Shown above the main CTA because, when it is there, it is
 * almost certainly what the user came back for: the app was killed in the
 * background while they were scanning.
 */

import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { Button } from '@/shared/ui';
import { useTranslation } from '@/shared/i18n';
import type { DraftSummary } from '@/shared/types/draft';

export interface DraftResumeCardProps {
  readonly draft: DraftSummary;
  readonly resuming: boolean;
  readonly onResume: () => void;
  readonly onDiscard: () => void;
}

export function DraftResumeCard({ draft, resuming, onResume, onDiscard }: DraftResumeCardProps): ReactNode {
  const { t } = useTranslation();
  const [coverUrl, setCoverUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!draft.cover) {
      setCoverUrl(null);
      return;
    }
    const url = URL.createObjectURL(draft.cover);
    setCoverUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [draft.cover]);

  return (
    <section
      className="flex w-full flex-col gap-3 rounded-2xl border border-primary/40 bg-surface p-3"
      aria-labelledby="draft-resume-title"
      data-testid="draft-resume"
    >
      <div className="flex items-center gap-3">
        <span className="h-16 w-12 shrink-0 overflow-hidden rounded-lg bg-surface-2">
          {coverUrl && <img src={coverUrl} alt="" className="h-full w-full object-cover" draggable={false} />}
        </span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span id="draft-resume-title" className="text-sm font-semibold text-text">
            {t('draft.title')}
          </span>
          <span className="text-xs text-text-muted" data-testid="draft-resume-count">
            {t('draft.pageCount', { n: draft.itemCount })}
          </span>
        </span>
      </div>
      <div className="flex gap-2">
        <Button
          type="button"
          variant="primary"
          className="flex-1"
          onClick={onResume}
          disabled={resuming}
          data-testid="draft-resume-continue"
        >
          {resuming ? t('common.processing') : t('draft.resume')}
        </Button>
        <Button type="button" variant="ghost" onClick={onDiscard} disabled={resuming} data-testid="draft-resume-discard">
          {t('draft.discard')}
        </Button>
      </div>
    </section>
  );
}
