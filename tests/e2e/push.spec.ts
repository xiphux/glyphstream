import { test, expect, type Page, type Worker } from './fixtures/test';
import { MOCK_REPLY, resetData, sendChatFromHome } from './helpers';

/**
 * Real push events through the built service worker. The unit tests cover each
 * outcome on a fake worker scope; this is what they can't see: that the worker
 * bundle has the handlers, and that page and worker understand each other.
 */

// The default headless shell refuses the notification permission.
test.use({ channel: 'chromium' });

test.beforeEach(async ({ context }) => {
	await resetData();
	await context.grantPermissions(['notifications']);
});

async function activeWorker(page: Page): Promise<Worker> {
	await page.evaluate(async () => {
		await navigator.serviceWorker.ready;
	});
	const [worker] = page.context().serviceWorkers();
	return worker;
}

/** A push as if from the browser's push service. */
async function push(page: Page, data: string) {
	const session = await page.context().newCDPSession(page);
	const registrationId = new Promise<string>((found) => {
		session.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
			if (registrations[0]) found(registrations[0].registrationId);
		});
	});
	await session.send('ServiceWorker.enable');
	await session.send('ServiceWorker.deliverPushMessage', {
		origin: new URL(page.url()).origin,
		registrationId: await registrationId,
		data,
	});
}

/** The titles in the notification tray. */
const shown = (page: Page) =>
	page.evaluate(async () => {
		const registration = await navigator.serviceWorker.getRegistration();
		return ((await registration?.getNotifications()) ?? []).map(({ title }) => title);
	});

/** Chromium has no way to tap, so this sends the event that a tap does. */
const tapFirst = (worker: Worker) =>
	worker.evaluate(async () => {
		const scope = globalThis as unknown as {
			registration: ServiceWorkerRegistration;
			NotificationEvent: new (type: string, init: { notification: Notification }) => Event;
		};
		const [notification] = await scope.registration.getNotifications();
		globalThis.dispatchEvent(new scope.NotificationEvent('notificationclick', { notification }));
	});

const payload = (conversationId: string) =>
	JSON.stringify({
		type: 'message_complete',
		conversationId,
		assistantMessageId: 'm',
		conversationTitle: 'A finished thread',
		preview: 'The reply',
		modality: 'chat',
		foregroundToast: true,
	});

test('a push while the app is open is a toast, and one it cannot read a notification', async ({
	page,
}) => {
	await page.goto('/');
	await activeWorker(page);

	await push(page, payload('another-thread'));
	await expect(page.getByText('A finished thread')).toBeVisible();
	expect(await shown(page)).toEqual([]);

	await push(page, 'not json');
	await expect.poll(() => shown(page), { intervals: [500] }).toEqual(['New message']);
});

test('tapping a notification opens its thread', async ({ page }) => {
	const id = await sendChatFromHome(page, 'Hello from a notification');
	await page.goto('/');
	const worker = await activeWorker(page);

	// Shaped like one that a worker from before pwa-kit showed.
	await worker.evaluate(async (conversationId) => {
		const { registration } = globalThis as unknown as { registration: ServiceWorkerRegistration };
		await registration.showNotification('Old', { tag: conversationId, data: { conversationId } });
	}, id);
	await expect.poll(() => shown(page), { intervals: [500] }).toEqual(['Old']);
	await tapFirst(worker);

	await expect(page).toHaveURL(new RegExp(`/chat/${id}$`));
});

test('tapping a notification for the open thread uncovers it and brings it up to date', async ({
	page,
	context,
	isMobile,
}) => {
	const id = await sendChatFromHome(page, 'First question');
	await page.reload();
	const worker = await activeWorker(page);

	// The thread goes on elsewhere, which this page doesn't hear about.
	const elsewhere = await context.newPage();
	await elsewhere.goto(`/chat/${id}`);
	await elsewhere.locator('textarea').first().fill('Second question');
	await elsewhere.getByRole('button', { name: 'Send message' }).click();
	await expect(elsewhere.getByText(MOCK_REPLY)).toHaveCount(2);
	await elsewhere.close();
	const secondQuestion = page.getByRole('main').getByText('Second question');
	await expect(secondQuestion).toHaveCount(0);

	if (isMobile) {
		await page.getByRole('button', { name: 'Open menu' }).click();
		await expect(page.locator('aside').first()).toBeInViewport();
	}
	await worker.evaluate(async (conversationId) => {
		const { registration } = globalThis as unknown as { registration: ServiceWorkerRegistration };
		await registration.showNotification('New', { tag: conversationId, data: { conversationId } });
	}, id);
	await expect.poll(() => shown(page), { intervals: [500] }).toEqual(['New']);
	await tapFirst(worker);

	await expect(secondQuestion).toBeVisible();
	if (isMobile) await expect(page.locator('aside').first()).not.toBeInViewport();
});
