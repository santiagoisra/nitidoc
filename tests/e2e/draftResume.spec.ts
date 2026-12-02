import { expect, test, chromium, type BrowserContext, type Page } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'document.png');

/**
 * In-progress scan survives the app being killed (draftAutosave.ts).
 *
 * The bug report: on Android, someone scanned a whole document, put the phone
 * down, came back — and nothing had been saved. Android kills a backgrounded
 * app's WebView renderer to reclaim memory; everything held only in memory
 * dies with it.
 *
 * These tests reproduce exactly that in real Chromium (the engine the Android
 * WebView runs): the renderer is CRASHED via `chrome://crash` — no unload, no
 * pagehide, no chance to save anything at the last moment — and the app is
 * reopened in a new tab of the same profile. Whatever comes back came out of
 * real IndexedDB.
 */

test.describe.configure({ timeout: 180_000 });

/** Kills the tab's renderer the way the OS kills a backgrounded app. */
async function killRenderer(page: Page): Promise<void> {
  const crashed = page.waitForEvent('crash');
  await page.goto('chrome://crash').catch(() => {
    // The navigation itself never completes: the renderer dies under it.
  });
  await crashed;
}

async function reopen(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto('/');
  return page;
}

test('camera captures taken before "Siguiente" survive a renderer kill and can be resumed', async () => {
  const browser = await chromium.launch({
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  try {
    const context = await browser.newContext({ baseURL: 'http://localhost:4173' });
    await context.grantPermissions(['camera']);
    const page = await reopen(context);

    await page.getByTestId('open-scanner').click();
    const video = page.getByTestId('camera-view-video');
    await expect(video).toBeVisible({ timeout: 15_000 });
    // The shutter silently ignores taps until the stream delivers frames.
    await expect
      .poll(() => video.evaluate((el) => (el as HTMLVideoElement).readyState), { timeout: 15_000 })
      .toBeGreaterThanOrEqual(2);

    const shutter = page.getByTestId('capture-button');
    for (let shot = 1; shot <= 3; shot += 1) {
      await expect(shutter).toBeEnabled({ timeout: 15_000 });
      await shutter.click();
      await expect(page.getByTestId('capture-count-badge')).toHaveText(String(shot), { timeout: 15_000 });
    }

    // Give the debounced autosave its window — the same "put the phone down"
    // pause the user took — then kill without any lifecycle event.
    await page.waitForTimeout(1_500);
    await killRenderer(page);

    const revived = await reopen(context);
    const card = revived.getByTestId('draft-resume');
    await expect(card).toBeVisible({ timeout: 10_000 });
    await expect(revived.getByTestId('draft-resume-count')).toContainText('3');

    await revived.getByTestId('draft-resume-continue').click();
    // Pending captures go back to the camera, counted, ready for "Siguiente".
    await expect(revived.getByTestId('capture-count-badge')).toHaveText('3', { timeout: 15_000 });

    await revived.getByTestId('capture-next').click();
    await expect(revived.getByTestId('adjust-screen')).toBeVisible({ timeout: 60_000 });
    await revived.getByTestId('adjust-next').click();
    await expect(revived.getByTestId('page-grid')).toBeVisible();
    // All three shots made it through to real pages.
    await expect(revived.locator('[data-testid^="page-grid-item-"]')).toHaveCount(3);
  } finally {
    await browser.close();
  }
});

test('processed pages survive a renderer kill, and discarding forgets them for good', async () => {
  const browser = await chromium.launch({
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream=deny'],
  });
  try {
    const context = await browser.newContext({ baseURL: 'http://localhost:4173' });
    const page = await reopen(context);

    // Nothing to resume on a clean profile.
    await expect(page.getByTestId('welcome-screen')).toBeVisible();
    await expect(page.getByTestId('draft-resume')).toHaveCount(0);

    await page.getByTestId('welcome-import-input').setInputFiles([FIXTURE_PATH, FIXTURE_PATH]);
    await expect(page.getByTestId('adjust-screen')).toBeVisible({ timeout: 60_000 });

    await page.waitForTimeout(1_500);
    await killRenderer(page);

    let revived = await reopen(context);
    await expect(revived.getByTestId('draft-resume-count')).toContainText('2', { timeout: 10_000 });
    await revived.getByTestId('draft-resume-continue').click();
    // Lands back on the per-page review it was killed on, with both pages.
    await expect(revived.getByTestId('adjust-screen')).toBeVisible({ timeout: 15_000 });
    await revived.getByTestId('adjust-next').click();
    await expect(revived.getByTestId('page-grid')).toBeVisible();
    await expect(revived.locator('[data-testid^="page-grid-item-"]')).toHaveCount(2);

    // Kill again mid-review, then discard: it must not come back.
    await revived.waitForTimeout(1_500);
    await killRenderer(revived);
    revived = await reopen(context);
    await expect(revived.getByTestId('draft-resume')).toBeVisible({ timeout: 10_000 });
    await revived.getByTestId('draft-resume-discard').click();
    await expect(revived.getByTestId('draft-resume')).toHaveCount(0);

    await revived.reload();
    await expect(revived.getByTestId('welcome-screen')).toBeVisible();
    await revived.waitForTimeout(1_000);
    await expect(revived.getByTestId('draft-resume')).toHaveCount(0);
  } finally {
    await browser.close();
  }
});

test('finishing a document ("Listo") clears the draft — it lives in the history instead', async () => {
  const browser = await chromium.launch({
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream=deny'],
  });
  try {
    const context = await browser.newContext({ baseURL: 'http://localhost:4173' });
    const page = await reopen(context);

    await page.getByTestId('welcome-import-input').setInputFiles(FIXTURE_PATH);
    await expect(page.getByTestId('adjust-screen')).toBeVisible({ timeout: 60_000 });
    await page.getByTestId('adjust-next').click();
    await page.getByTestId('grid-finish').click();
    await expect(page.getByTestId('done-export-pdf')).toBeVisible({ timeout: 15_000 });

    await page.waitForTimeout(1_500);
    await killRenderer(page);

    const revived = await reopen(context);
    await expect(revived.getByTestId('welcome-screen')).toBeVisible();
    await revived.waitForTimeout(1_000);
    await expect(revived.getByTestId('draft-resume')).toHaveCount(0);
    await revived.getByTestId('welcome-history').click();
    await expect(revived.getByTestId('history-card')).toHaveCount(1, { timeout: 10_000 });
  } finally {
    await browser.close();
  }
});
