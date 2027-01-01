<script lang="ts">
	import '../app.css';
	import { onMount } from 'svelte';
	import type { Snippet } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { onNotificationTap } from '@xiphux/pwa-kit/push/browser';
	import favicon from '#lib/assets/favicon.svg';
	import UpdateBanner from '#lib/components/UpdateBanner.svelte';
	import { toast } from '#lib/toast.svelte.js';
	import { randomUUID } from '#lib/uuid.js';
	import { streamPresence } from '#lib/stream-presence.svelte.js';
	import { syncAppBadgeFromWindow } from '#lib/sw/badge.js';
	import { onLegacyNotificationTap } from '#lib/sw/legacy-tap.js';
	import { notificationBody, notificationTitle } from '#lib/sw/notification-copy.js';
	import { syncSurfaceChrome } from '#lib/theme-color.js';
	import type { ActiveConversationReport, SwClientMessage } from '#lib/types/push.js';
	import { resolve } from '$app/paths';
	import { isStandaloneDisplay } from '#lib/app-lock.js';

	let { children }: { children: Snippet } = $props();

	// Presence heartbeat. Reports which conversation this tab is actively
	// RENDERING a generation for (streamPresence, published by the chat page)
	// so notifyConversationComplete can suppress a redundant cross-device push
	// while a device is truly rendering the completion in place — the
	// per-device SW arbiter can't see across devices. We report only while
	// generating (not merely parked-visible on the thread): a parked tab holds
	// no stream and would show stale content, so suppressing its other devices
	// would silence a completion nobody sees. viewerId is per-page-load, for
	// per-tab precision — a session id is shared by every tab in the browser.
	const HEARTBEAT_MS = 25_000;
	let presenceViewerId: string | null = null;
	// The conversation we last posted `true` for — diffed against the desired
	// state so we clear the old thread before announcing a new one.
	let reportedConv: string | null = null;

	function postPresence(conversationId: string, visible: boolean) {
		if (!presenceViewerId) return;
		void fetch('/api/presence', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ conversationId, viewerId: presenceViewerId, visible }),
			// keepalive lets the visible:false beat survive an unloading page.
			keepalive: true,
		}).catch(() => {});
	}

	// The conversation we should currently be reporting presence for: the one
	// this tab is rendering a generation for, but only while visible (if you
	// submit on desktop then switch to your phone, the hidden desktop must stop
	// suppressing the phone).
	function desiredPresenceConv(): string | null {
		const conv = streamPresence.conversationId;
		return conv && document.visibilityState === 'visible' ? conv : null;
	}

	// Reconcile server presence with the desired state, and refresh the TTL when
	// unchanged (keeps a long stream — e.g. video — alive across heartbeats).
	function syncPresence() {
		const want = desiredPresenceConv();
		if (want === reportedConv) {
			if (reportedConv) postPresence(reportedConv, true);
			return;
		}
		if (reportedConv) postPresence(reportedConv, false);
		reportedConv = want;
		if (want) postPresence(want, true);
	}

	// Bound via <svelte:window>/<svelte:document> at the top of the template.
	function onAppResume() {
		syncPresence();
		// Backstop for the app-icon badge. The chat route clears a thread's
		// notification when you look at it, and the SW re-derives on tap, but
		// a notification swiped away from the lock screen fires nothing we can
		// rely on (`notificationclose` is unevenly supported, WebKit most of
		// all). Re-deriving from the tray whenever the app comes forward is a
		// cheap self-heal — and because it counts the tray rather than
		// decrementing a tally, it can't clear a badge that's still earned
		// just because the app was opened.
		if (document.visibilityState === 'visible') void syncAppBadgeFromWindow();
	}
	/**
	 * A resume is TWO events, not one, and the second is the one that matters
	 * here. iOS suspends a backgrounded standalone PWA and restores it from the
	 * bfcache, which fires `pageshow` and no `visibilitychange` — so a backstop
	 * wired to visibility alone never ran for the long background waits, which
	 * are precisely the ones an OS notification is raised for. The (app) layout
	 * already pairs the two events for its conversation refresh; the badge needs
	 * the same pair, and so does the chat route's notification acknowledgment.
	 *
	 * Persisted restores only — a fresh load's `pageshow` is covered by the mount
	 * sync below.
	 *
	 * A platform that fires BOTH events for one restore (Chrome pairs them on a
	 * back-navigation) runs this twice, deliberately without the `resumeInFlight`
	 * guard the (app) layout uses for its own pair. Both halves already dedupe at
	 * a finer grain than an outer flag could: `syncPresence` diffs the desired
	 * conversation against what it last reported, so a repeat costs a TTL refresh
	 * when something IS being reported and no request at all when nothing is, and
	 * the badge is recounted from the tray rather than adjusted. A coarse
	 * "already resumed" flag could only make that worse — `visibilitychange` also
	 * fires on the way OUT, where `syncPresence` is what stops a hidden device
	 * suppressing pushes to the user's other one, and swallowing that beat costs
	 * far more than the duplicate it saves.
	 */
	function onAppResumePageShow(e: PageTransitionEvent) {
		if (!e.persisted) return;
		onAppResume();
	}
	function onPresencePageHide() {
		if (reportedConv) postPresence(reportedConv, false);
	}

	// One-time setup + teardown for the parts that aren't plain listeners. Reads
	// no reactive state, so it runs once on mount and cleans up on destroy
	// (browser-only — effects don't run in SSR). Defined before the tracking
	// effect so the viewerId exists on first sync.
	$effect(() => {
		presenceViewerId ??= randomUUID();
		const heartbeat = setInterval(syncPresence, HEARTBEAT_MS);
		return () => clearInterval(heartbeat);
	});

	// React to generation start/stop (and thread switches, which null out
	// streamPresence.conversationId via the chat page's cleanup).
	$effect(() => {
		// Track the reactive source, then reconcile.
		void streamPresence.conversationId;
		syncPresence();
	});

	// Bring the browser chrome in step with whatever this page actually
	// painted. Without it, /login, /join/<token> and /setup keep app.html's
	// static default for their whole lifetime, so a dark-scheme user gets a
	// near-white iOS status bar over a dark page — on the first screens a new
	// or re-authenticating user sees.
	//
	// Here in the ROOT layout rather than in `(auth)`'s own layout (which
	// exists, for the status-bar sampler, and could host an effect) so it also
	// covers any route group added later.
	//
	// One call at mount, not a live subscription, and that is deliberate: those
	// pages resolve `data-scheme` once from app.html's pre-paint script and
	// nothing re-resolves it afterwards, so if the OS scheme flips underneath
	// them the PAGE doesn't re-theme either. A meta that stayed in step with
	// the OS would then disagree with the pixels. Matching the page is the
	// property that matters.
	//
	// `(app)` re-runs this from its own theme/scheme effects, which own the
	// authoritative prefs; parent effects run before child ones, so this is
	// simply re-affirmed there. syncSurfaceChrome is idempotent.
	$effect(() => {
		syncSurfaceChrome();
	});

	// Take the status-bar reading now, while the page is still as it launched.
	// It cannot be taken later: the debug panel that reports it is reached
	// through the sidebar drawer, whose scrim then covers the point being
	// sampled. Standalone-only and once per process — see the module.
	// Imported on demand: only the lazy debug panel ever reads the result, so
	// the scan has no business in every route's initial load (~0.9 KB gzip).
	// The import still settles long before anyone can open the drawer, and
	// the pre-gate keeps browser tabs from fetching the chunk at all.
	$effect(() => {
		if (!isStandaloneDisplay()) return;
		void import('#lib/status-bar-probe.js').then((m) => m.captureColdLaunchProbe());
	});

	// A new version is offered in UpdateBanner rather than loaded at once: a
	// silent reload can yank an in-flight stream or an unsaved draft out from
	// under the user. Dismissing it leaves the new worker waiting.
	let updateAvailable = $state(false);
	let triggerUpdate: (() => void) | null = $state(null);

	/** Registers the service worker, and looks for a new one on every app resume. */
	async function watchServiceWorker() {
		// On demand: none of it is needed for the first paint.
		const { registerWorker, watchForUpdates } = await import('@xiphux/pwa-kit/update');
		const updates = registerWorker('/service-worker.js', {
			build: __APP_VERSION__,
			registration: { scope: '/' },
			onUpdate: () => {
				updateAvailable = true;
			},
			// Nothing on the page depends on a worker, so a failure just leaves the
			// app uncached — but it includes a worker that throws as it loads (a
			// build that stopped forwarding `define`), so say so.
			onError: (err) => console.warn('Service worker registration failed', err),
		});
		watchForUpdates(updates.check);
		triggerUpdate = updates.activate;
	}

	onMount(() => {
		// Tell the server this browser is the installed app, so app lock's idle
		// clock applies to it (the server can't see display-mode). Every launch,
		// login page included, so the marker's lifetime keeps renewing. See
		// server/auth/app-lock.ts.
		if (isStandaloneDisplay()) {
			void fetch('/api/auth/app-lock/device', { method: 'POST' }).catch(() => {});
		}

		// Cold launch: no resume event will fire, so nothing else re-derives the
		// badge until the app is next backgrounded and brought forward. A
		// notification swiped away while the app wasn't running would otherwise
		// leave its count on the icon for the whole session. Counts the tray, so
		// on a launch that DOES have notifications waiting it sets the badge
		// rather than clearing it.
		void syncAppBadgeFromWindow();

		// SW -> client messages: the push handler posts these when a
		// thread completes for a user on a different page. The SW only
		// posts when the action is *meant* for this client; we don't
		// need to re-arbitrate here. Registered unconditionally because
		// in dev there's still a `serviceWorker` object available, even
		// when the SW itself isn't registered — the listener just stays
		// quiet.
		if ('serviceWorker' in navigator) {
			navigator.serviceWorker.addEventListener('message', (ev) => {
				const data = ev.data as SwClientMessage | undefined;
				if (!data) return;
				if (data.kind === 'query_active_conversation') {
					// The SW is arbitrating a push and needs to know —
					// authoritatively, from the page itself — which
					// conversation this window is on and whether it's
					// visible. WindowClient.url can't be trusted for SPA
					// routes, so we answer over the port the SW handed us.
					ev.ports[0]?.postMessage({
						conversationId: page.params.id ?? null,
						visible: document.visibilityState === 'visible',
					} satisfies ActiveConversationReport);
					return;
				}
				if (data.kind === 'message_complete_toast') {
					const { conversationId } = data.payload;
					// Heading and body from the same resolvers the OS notification uses, so
					// the two surfaces say the same thing — which is the entire reason
					// notification-copy.ts exists. The content gate is already baked into
					// the payload the server built, so there is nothing to re-decide here:
					// an opted-out user's payload resolves to a bare modality line, an
					// opted-in one to the thread title over its preview.
					//
					// A description of `undefined` (the opted-out case) is a single-line
					// toast, which is what the store's optional `description` is for. Do
					// NOT reintroduce a branch here on whether a title is present: the
					// resolvers own that decision, and the last version of that branch
					// spread `description` into an option the store did not declare, so
					// the body never rendered at all.
					toast.info(notificationTitle(data.payload), {
						description: notificationBody(data.payload),
						action: {
							label: 'Open',
							handler: () => goto(resolve(`chat/${conversationId}`)),
						},
						duration: 6000,
					});
				}
			});

			const stopTaps = onNotificationTap(openTappedThread, { includeCurrent: true });
			onLegacyNotificationTap(openTappedThread);

			// Production builds only: in dev, Kit serves the worker as an unbundled
			// module, and an installed copy would cache a dev server's chunks.
			if (import.meta.env.PROD) void watchServiceWorker();
			return stopTaps;
		}
		return undefined;
	});

	/**
	 * Show the thread of a tapped notification with its latest messages. If it is
	 * open already, a navigation still closes the mobile drawer over it, but
	 * reloads nothing unless told to.
	 */
	function openTappedThread(path: string) {
		const isOpen = path === page.url.pathname;
		void (isOpen ? goto(path, { replace: true, reset: false, refreshAll: true }) : goto(path));
	}

	function dismissUpdate() {
		updateAvailable = false;
	}
</script>

<svelte:window onpagehide={onPresencePageHide} onpageshow={onAppResumePageShow} />

<svelte:document onvisibilitychange={onAppResume}></svelte:document>

<svelte:head>
	<link rel="icon" href={favicon} />
	<title>GlyphStream</title>
</svelte:head>

{@render children()}

{#if updateAvailable && triggerUpdate}
	<UpdateBanner onRefresh={triggerUpdate} onDismiss={dismissUpdate} />
{/if}
