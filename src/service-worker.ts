/// <reference lib="webworker" />

/**
 * GlyphStream service worker.
 *
 * Three responsibilities:
 *
 * 1. Serve the static bundle from Cache Storage. Two mechanisms, and the
 *    difference is load-bearing: the root-level shell (`__PRECACHE_MANIFEST__`,
 *    listed by vite.config.ts) is PRECACHED at install, while the hashed
 *    `/_app/immutable/*` chunks are cached at RUNTIME as they're fetched (see
 *    #lib/sw/asset-route for why that split, and why precaching the chunks is
 *    the wrong tool). Those two routes are the whole interception surface:
 *    /api/*, SSE streams and SSR'd HTML still pass straight through to the
 *    network, which is the "default route is no route" behavior that makes
 *    injectManifest cleaner than generateSW for our shape.
 *
 * 2. Show what the server's notify pipeline pushes. pwa-kit handles the
 *    events; whether a push becomes silence, an in-app toast or an OS
 *    notification is decided in #lib/sw/push-content.
 *
 * 3. Keep the home-screen app-icon badge in step with the notification
 *    tray: raised when a notification is shown, re-derived when one is tapped
 *    or dismissed. The counting rules live in #lib/sw/badge.
 */

import { precacheAndRoute } from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { CacheFirst } from 'workbox-strategies';
import { ExpirationPlugin } from 'workbox-expiration';
import {
	CHUNK_CACHE_MAX_ENTRIES,
	CHUNK_CACHE_NAME,
	isImmutableAsset,
} from '#lib/sw/asset-route.js';
import { FALLBACK, notificationFor, tapUrl } from '#lib/sw/push-content.js';
import { raiseAppBadge, syncAppBadge } from '#lib/sw/badge.js';
import { pushStore } from '#lib/push-store.js';
import { installPush } from '@xiphux/pwa-kit/push/worker';
import { installUpdates } from '@xiphux/pwa-kit/update/worker';

// SW context: redeclare `self` with the correct worker-scope type so
// addEventListener and clients/registration narrow correctly.
declare const self: ServiceWorkerGlobalScope;

// The root-level icons and the manifest, content-hashed — see vite.config.ts
// for why only those.
declare const __PRECACHE_MANIFEST__: Array<{ url: string; revision: string }>;

precacheAndRoute(__PRECACHE_MANIFEST__);

// Serve the hashed client bundle from Cache Storage. `CacheFirst` with no
// revalidation is the aggressive strategy and also the safe one here: the URLs
// are content-hashed, so a given URL's bytes never change and a hit can never be
// stale. A new build asks for new URLs and simply misses.
//
// This is a RUNTIME route, not a precache entry — see asset-route.ts for why the
// distinction is the whole point, and for the measurement that motivated it.
registerRoute(
	({ url, sameOrigin }) => isImmutableAsset({ url, sameOrigin }),
	new CacheFirst({
		cacheName: CHUNK_CACHE_NAME,
		plugins: [
			new ExpirationPlugin({
				// Entry cap only — no `maxAgeSeconds`. See asset-route.ts: workbox
				// measures that against the response's `Date` header rather than last
				// use, so any value there schedules a full-bundle re-download.
				maxEntries: CHUNK_CACHE_MAX_ENTRIES,
				// Fires when `cache.put` itself throws QuotaExceededError — a device
				// genuinely out of room — at which point dropping this cache and
				// starting empty is right, since every entry is re-fetchable and none
				// of it is user data. Note this does NOT cover WebKit reclaiming
				// storage in the background, which happens silently with no exception
				// for anything to catch; that path just looks like a cache miss.
				purgeOnQuotaError: true,
			}),
		],
	}),
);

// The worker waits until the user accepts the update in UpdateBanner. Never
// skipWaiting() on install: it would take over the open page without the banner,
// and leave it running the old client bundle against the new server.
//
// The build is also what makes each release's worker differ in bytes. Nothing
// else in it does, and a browser takes an identical script for no update at all.
installUpdates(self, { build: __APP_VERSION__ });

// So that a first visit already gets its chunks cached.
self.addEventListener('activate', (event) => {
	event.waitUntil(self.clients.claim());
});

installPush(self, {
	fallback: FALLBACK,
	defaults: {
		// Raster, not SVG: Android won't reliably render an SVG notification
		// icon. `badge` is the monochrome status-bar glyph — Android tints it
		// from the alpha channel, so it needs the transparent glyph-only asset
		// (the full-bleed icon would render as a solid blob).
		icon: '/icon-192.png',
		badge: '/badge-96.png',
	},
	notification: (payload, { windows }) => notificationFor(payload, windows),
	tapUrl,
	onTrayChange: (change) =>
		change === 'shown' ? raiseAppBadge(self.registration) : syncAppBadge(self.registration),
	resubscribe: pushStore,
});
