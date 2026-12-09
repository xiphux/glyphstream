import { test, expect } from './fixtures/test';
import { MOCK_REPLY, resetData, selectModel, sendChatFromHome } from './helpers';

/**
 * A reply still being written when you come back to it shows what it has
 * written, and keeps writing — not a "Thinking…" placeholder and a timer over
 * text that already exists. The page that sent the turn dropped its stream on
 * the way out, so everything shown on return comes from following the turn
 * through `/api/conversations/:id/stream`.
 *
 * Prompts carry mock-upstream's GLACIAL_MARKER: about a second a word, so the
 * reply outlasts two page loads.
 */

test.beforeEach(() => resetData());

test('a reply in progress picks up where it is on return', async ({ page }) => {
	const other = await sendChatFromHome(page, 'Somewhere else to go');

	// The slow reply opens its conversation, so any of its words on screen are
	// its own — not an earlier reply's.
	await page.goto('/');
	await selectModel(page, /^Mock Chat Slow$/);
	await page.locator('textarea').first().fill('GLACIAL_STREAM keep talking');
	await page.getByRole('button', { name: 'Send message' }).click();
	await page.waitForURL(/\/chat\/[^/]+$/);
	const generating = new URL(page.url()).pathname.split('/').at(-1)!;
	await expect(page.getByText(/^Hello/)).toBeVisible();

	await page.goto(`/chat/${other}`);
	await expect(page.getByRole('button', { name: 'Select model' })).toBeVisible();
	await page.goto(`/chat/${generating}`);

	// Read together, in one snapshot: text on screen while the turn is still
	// running. Text after it finished would prove nothing; it's saved by then.
	await expect
		.poll(() =>
			page.evaluate(() => ({
				running: !!document.querySelector('[aria-label="Stop generation"]'),
				written: document.body.innerText.includes('Hello from'),
			})),
		)
		.toEqual({ running: true, written: true });

	// It finishes in place, once: the followed text gives way to the saved reply.
	await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible({
		timeout: 20_000,
	});
	await expect(page.getByText(MOCK_REPLY)).toHaveCount(1);
});
