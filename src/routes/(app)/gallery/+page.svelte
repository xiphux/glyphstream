<script lang="ts">
	import { errorMessageFromResponse } from '#lib/fetch-error.js';
	import { tick, untrack } from 'svelte';
	import { afterNavigate, goto, invalidate } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import { Popover, Switch } from 'bits-ui';
	import {
		ChevronLeft,
		Search,
		SlidersHorizontal,
		SquareCheck,
		Star,
		Trash2,
	} from '@lucide/svelte';
	import MediaLightbox from '#lib/components/MediaLightbox.svelte';
	import { confirmDialog } from '#lib/confirm.svelte.js';
	import GalleryTimelineRail from '#lib/components/GalleryTimelineRail.svelte';
	import GalleryTile from '#lib/components/GalleryTile.svelte';
	import GalleryCornerBadges from '#lib/components/GalleryCornerBadges.svelte';
	import type { Granularity } from '#lib/gallery-date-buckets.js';
	import { buildLayoutSections, monthTicksFromLayout } from '#lib/gallery-layout.js';
	import { promptRunKey } from '#lib/gallery-stacks.js';
	import { GalleryFeed } from '#lib/gallery-feed.svelte.js';
	import { MediaItemCache } from '#lib/media-item-cache.js';
	import { computeSectionWindows, type WindowConstants } from '#lib/gallery-window.js';
	import type {
		CustomModelSummary,
		GalleryLayout,
		GalleryUnit,
		GalleryUnitsPage,
		MediaConversationRef,
		MediaListItem,
		ModelFacet,
	} from '#lib/types/api.js';
	import { toast } from '#lib/toast.svelte.js';

	let {
		data,
	}: {
		data: {
			mode: 'browse' | 'search';
			searchItems?: MediaListItem[];
			kind: 'image' | 'video' | null;
			model: string | null;
			favorite: boolean;
			modelFacets: Array<ModelFacet & { label: string }>;
			q: string | null;
			sort: 'relevance' | 'newest';
			/** From the (app) layout — the presets an image can be made the
			 *  avatar of. */
			customModels: CustomModelSummary[];
		};
	} = $props();

	// Search is a relevance-ranked mode: date headers, timeline rail, and stacking
	// are all suspended; results come pre-ranked + cursorless from the server as a
	// flat MediaListItem list.
	const searching = $derived(!!data.q);

	// Viewer's UTC offset in minutes; every layout/units fetch passes it so the
	// day buckets match the local-time section headers. Browse is fetched
	// client-side on mount with this offset (never SSR'd — the server has no
	// viewer tz), so the buckets are local-correct from the first load.
	const tzOffset = () => -new Date().getTimezoneOffset();

	// A hung fetch must never strand the grid in a loading/placeholder state with
	// no recovery, so every gallery fetch is time-boxed with an AbortController.
	// On timeout the fetch rejects, the caller's catch/finally runs, and the
	// range/reload becomes retriable again.
	async function fetchWithTimeout(url: string, ms = 15_000): Promise<Response> {
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(), ms);
		try {
			return await fetch(url, { signal: ctrl.signal });
		} finally {
			clearTimeout(timer);
		}
	}

	// Two failure channels, kept distinct so a delete error can't masquerade as a
	// recoverable load error (and vice versa): `loadError` is for the browse
	// layout/units fetches — its banner offers Retry, which re-runs the load —
	// while `error` is for delete / lightbox failures, whose banner has no Retry
	// (there's nothing for a generic reload to re-attempt).
	let loadError = $state<string | null>(null);
	let error = $state<string | null>(null);
	let deletingId = $state<string | null>(null);

	// --- Browse feed (layout-driven virtualization) -------------------------
	// The server owns stacking + counts (see computeGalleryLayout / listGalleryUnits);
	// the feed reserves exact height from the per-day unit counts and streams thin
	// unit descriptors for the visible range. See #lib/gallery-feed.
	let stacking = $state(true);
	let granularity = $state<Granularity>('month');

	// The row-level filter trio, shared by EVERY filtered media read — the
	// layout/units pair and the stack drill-in alike. Its own function because the
	// drill-in wants these three and not `stack`/`tzOffset`, and hand-copying the
	// subset is what let the favorites filter go missing from `loadDrillMembers`
	// while the grid was already applying it: the card counted starred members and
	// the drill returned the unfiltered bucket, or — for a prompt run, whose key is
	// derived from the filtered leader — nothing at all. Add a new filter here and
	// both paths get it.
	function mediaFilterParams(): URLSearchParams {
		const p = new URLSearchParams();
		if (data.kind) p.set('kind', data.kind);
		if (data.model) p.set('model', data.model);
		if (data.favorite) p.set('fav', '1');
		return p;
	}

	// The layout + units fetches: the filter trio plus the two params that shape
	// how rows are grouped and bucketed. Built in one place so the two (which MUST
	// agree for the unit offsets to line up with the layout's reserved section
	// heights) can't drift.
	function galleryFilterParams(): URLSearchParams {
		const p = mediaFilterParams();
		if (!stacking) p.set('stack', 'false');
		p.set('tzOffset', String(tzOffset()));
		return p;
	}

	async function fetchUnitsPage(offset: number, limit: number): Promise<GalleryUnitsPage> {
		const p = galleryFilterParams();
		p.set('offset', String(offset));
		p.set('limit', String(limit));
		const res = await fetchWithTimeout(`/api/media/units?${p}`);
		if (!res.ok) throw new Error(await errorMessageFromResponse(res));
		return (await res.json()) as GalleryUnitsPage;
	}

	// A stale feed reseeds in place: the user is mid-scroll, so no jump to the top.
	const feed = new GalleryFeed({
		fetchPage: fetchUnitsPage,
		onError: (m) => (loadError = m),
		onStale: () => void reloadFeed(),
	});

	// True until the first browse layout lands (browse isn't SSR'd — see the load
	// function), so the grid shows a skeleton rather than a false "empty" state.
	// svelte-ignore state_referenced_locally
	let browseLoading = $state(data.mode === 'browse');

	// Search results (flat, ranked). Only used in search mode.
	// `.raw` — replaced wholesale whenever the search payload changes.
	// svelte-ignore state_referenced_locally
	let searchItems = $state.raw<MediaListItem[]>(
		data.mode === 'search' ? [...(data.searchItems ?? [])] : [],
	);

	// Monotonic token guarding `reloadFeed` against out-of-order responses: a
	// rapid filter/stacking toggle fires overlapping reloads, and without this the
	// last one to *resolve* (not the last issued) would win and install a stale
	// filter's layout. Bumped synchronously at entry; a superseded call bails
	// before committing. (`feed.#generation` only guards demand-loaded pages, not
	// the reseed itself.)
	let reloadGen = 0;

	// Refetch the whole layout + first units page with the real tz / current
	// stacking. Bumps the feed generation, so any in-flight page from the previous
	// filter/tz is discarded rather than landing in the fresh cache.
	async function reloadFeed(resetScroll = false) {
		const gen = ++reloadGen;
		const p = galleryFilterParams();
		const unitsParams = galleryFilterParams();
		unitsParams.set('offset', '0');
		unitsParams.set('limit', String(GalleryFeed.PAGE));
		try {
			const [lr, ur] = await Promise.all([
				fetchWithTimeout(`/api/media/layout?${p}`),
				fetchWithTimeout(`/api/media/units?${unitsParams}`),
			]);
			if (!lr.ok || !ur.ok) throw new Error('Failed to load gallery');
			const layout = (await lr.json()) as GalleryLayout;
			const unitsPage = (await ur.json()) as GalleryUnitsPage;
			if (gen !== reloadGen) return; // superseded by a newer reload — discard
			feed.seed(layout, unitsPage.units);
			loadError = null;
			// On a filter/stacking change, snap to the top as the new layout lands:
			// the seeded first page always covers the top viewport, so the grid fills
			// with real tiles instead of flashing placeholders (which a deep scroll
			// position would show until its range demand-loaded). A delete keeps its
			// place instead.
			if (resetScroll && scrollContainer) {
				scrollContainer.scrollTop = 0;
				scrollTop = 0;
			}
		} catch (e) {
			if (gen === reloadGen) loadError = e instanceof Error ? e.message : 'Failed to load gallery';
		} finally {
			// Only the latest reload owns the skeleton flag — a superseded call must
			// not clear it while the current one is still loading.
			if (gen === reloadGen) browseLoading = false;
		}
	}

	// Search order: Relevance (bm25, fused with the semantic leg) or Newest. A
	// bare-name query that every hit contains once leaves bm25 ranking on prompt
	// length alone, which reads as random, so Newest is the escape hatch. A URL
	// param like the facets so it survives a reload and a new query. The server
	// sorts, not the client: the result set is capped, and the newest matches
	// aren't the best-scoring ones put in date order.
	const searchSort = $derived(data.sort);
	function setSearchSort(sort: 'relevance' | 'newest') {
		const url = new URL(page.url.href);
		if (sort === 'newest') url.searchParams.set('sort', 'new');
		else url.searchParams.delete('sort');
		// A re-sort reorders everything, so the place you were scrolled to means
		// nothing. Once the new order has landed, not before — it's a load.
		void goto(url, { reset: false, replace: true }).then(() => {
			if (scrollContainer) {
				scrollContainer.scrollTop = 0;
				scrollTop = 0;
			}
		});
	}

	// Keep search results in sync with SSR navigation (each keystroke re-runs load).
	// Only when the load really re-ran, i.e. handed over a new array. Kit gives the
	// page a new `data` on every commit, including the layout-only reload on each
	// return to the app, which this load doesn't re-run for — its `searchItems` is
	// then the same array as before, and copying it again would undo every star
	// and removal made on this page since.
	let syncedSearchItems: MediaListItem[] | undefined;
	$effect(() => {
		if (data.mode !== 'search' || data.searchItems === syncedSearchItems) return;
		syncedSearchItems = data.searchItems;
		searchItems = [...(data.searchItems ?? [])];
	});

	// The filters as one primitive. The effect below reads THIS rather than
	// `data.kind` etc.: a replaced `data` object with the same filters — the
	// (app) layout's deferred refetch on every cold load, its refresh on
	// focus/resume — re-runs anything that reads through `data`, and the feed
	// would refetch layout + units and jump back to the top. A derived string
	// only notifies when its value changes.
	const browseFilterKey = $derived(`${data.kind}|${data.model}|${data.favorite}`);
	// Load / reload the browse layout+units client-side whenever the filters or
	// stacking change (and once on mount). Fetched here — not SSR'd — so the day
	// buckets use the viewer's real tz. Waits for the tiles before any test/user
	// interaction, so there's no mid-interaction reseed.
	$effect(() => {
		if (searching) return;
		// deps: filters + stacking
		void browseFilterKey;
		void stacking;
		// Skeleton only for a genuine first load (no layout yet); a filter/stacking
		// change keeps the current grid until the new units land. untrack so reading
		// the layout doesn't feed back into this effect.
		if (untrack(() => feed.layout) === null) browseLoading = true;
		// Untracked: reloadFeed reads `data` synchronously (galleryFilterParams)
		// before its first await, which would make this effect depend on the
		// whole `data` object again despite the key above.
		untrack(() => void reloadFeed(true));
	});

	// --- Filters ------------------------------------------------------------
	const kindFilter = $derived(data.kind);

	const modelOptions = $derived(
		data.model != null && !data.modelFacets.some((f: { value: string }) => f.value === data.model)
			? [...data.modelFacets, { value: data.model, label: data.model, count: 0 }]
			: data.modelFacets,
	);

	function setKind(k: 'image' | 'video' | null) {
		const url = new URL(page.url.href);
		if (k) url.searchParams.set('kind', k);
		else url.searchParams.delete('kind');
		void goto(url, { reset: false, replace: false });
	}

	function setModel(m: string | null) {
		const url = new URL(page.url.href);
		if (m) url.searchParams.set('model', m);
		else url.searchParams.delete('model');
		void goto(url, { reset: false, replace: false });
	}

	// A URL param like the other facets rather than local state, so Favorites
	// composes with kind/model/search for free, survives a reload, and is
	// linkable — and so the page load can narrow the model facet counts to the
	// starred set the grid is actually showing.
	function setFavorite(on: boolean) {
		const url = new URL(page.url.href);
		if (on) url.searchParams.set('fav', '1');
		else url.searchParams.delete('fav');
		void goto(url, { reset: false, replace: false });
	}

	// --- Prompt search box --------------------------------------------------
	// svelte-ignore state_referenced_locally
	let queryText = $state(data.q ?? '');
	// The query this page last pushed into the URL. A search navigation lands
	// after the debounce, by which time the user has usually typed more — so
	// the box resyncs from the URL only when the URL's query is one we didn't
	// put there (back/forward, a link). Resyncing on our own commit would revert
	// the box to the searched prefix, eating whatever was typed meanwhile.
	// svelte-ignore state_referenced_locally
	let committedQuery = data.q ?? '';
	let queryDebounce: ReturnType<typeof setTimeout> | null = null;
	let searchOpen = $state(false);
	let searchInput = $state<HTMLInputElement | null>(null);
	const searchExpanded = $derived(searchOpen || !!data.q);

	afterNavigate(({ to, shallow, type }) => {
		// Skip shallow updates — see the note at the (app) layout's afterNavigate.
		if (shallow && type === 'goto') return;

		const q = to?.url.searchParams.get('q')?.trim() ?? '';
		if (q === committedQuery) return;
		if (queryDebounce) clearTimeout(queryDebounce);
		committedQuery = q;
		queryText = q;
	});

	function openSearch() {
		searchOpen = true;
		void tick().then(() => searchInput?.focus());
	}
	function onSearchBlur() {
		if (!queryText.trim() && !data.q) searchOpen = false;
	}
	function commitQuery(q: string) {
		const url = new URL(page.url.href);
		const trimmed = q.trim();
		committedQuery = trimmed;
		if (trimmed) url.searchParams.set('q', trimmed);
		else {
			url.searchParams.delete('q');
			url.searchParams.delete('sort');
		}
		void goto(url, { reset: false, replace: true });
	}
	function onQueryInput() {
		if (queryDebounce) clearTimeout(queryDebounce);
		queryDebounce = setTimeout(() => commitQuery(queryText), 250);
	}
	function clearQuery() {
		if (queryDebounce) clearTimeout(queryDebounce);
		queryText = '';
		searchOpen = false;
		commitQuery('');
	}

	const viewNonDefault = $derived(!stacking || granularity !== 'month');
	// Only what the mobile popover hides: Favorites sits in the bar at every width
	// and shows its own pressed state, so it doesn't light the popover's dot.
	const filterActive = $derived(kindFilter !== null || data.model != null);

	// --- Sections (from the layout) -----------------------------------------
	const sections = $derived(feed.layout ? buildLayoutSections(feed.layout.days, granularity) : []);
	const sectionUnitCounts = $derived(sections.map((s) => s.unitCount));

	// --- Drill-in -----------------------------------------------------------
	// Opening a stack fetches its full member set (thin units hold only ≤4
	// previews). Conversation stacks + prompt runs both resolve via
	// /api/media/unit-members.
	let drillUnit = $state<GalleryUnit | null>(null);
	let drillItems = $state<MediaListItem[] | null>(null);
	let drillLoading = $state(false);
	let drillError = $state<string | null>(null);
	let savedGalleryScroll = 0;

	// Fetch the members of the currently-open stack. Guarded by `drillUnit.key` so
	// a stale response (the user drilled elsewhere meanwhile) can't land.
	async function loadDrillMembers(u: GalleryUnit) {
		drillItems = null;
		drillError = null;
		drillLoading = true;
		// Must carry the same row filters the grid was grouped under, or the members
		// won't be the ones the card counted — see `mediaFilterParams`.
		const p = mediaFilterParams();
		p.set('key', u.key);
		try {
			const res = await fetchWithTimeout(`/api/media/unit-members?${p}`);
			if (!res.ok) throw new Error(await errorMessageFromResponse(res));
			const body = (await res.json()) as { items: MediaListItem[] };
			if (drillUnit?.key === u.key) drillItems = body.items;
		} catch (e) {
			if (drillUnit?.key === u.key) {
				drillError = e instanceof Error ? e.message : 'Failed to open stack';
				drillItems = [];
			}
		} finally {
			if (drillUnit?.key === u.key) drillLoading = false;
		}
	}

	function openStack(u: GalleryUnit) {
		// Capture the gallery scroll synchronously — and ONLY when entering from the
		// gallery (guarded by `drillUnit === null`), never while already drilled in,
		// so the drill grid's own (near-zero) offset can't clobber the saved gallery
		// position. The DOM swap to the shorter drill grid would otherwise clamp
		// scrollTop before we read it.
		if (drillUnit === null && scrollContainer) savedGalleryScroll = scrollContainer.scrollTop;
		drillUnit = u;
		void loadDrillMembers(u);
		void tick().then(() => {
			if (scrollContainer) scrollContainer.scrollTop = 0;
		});
	}

	function closeDrill() {
		drillUnit = null;
		drillItems = null;
		drillError = null;
		void tick().then(() => {
			if (scrollContainer) scrollContainer.scrollTop = savedGalleryScroll;
		});
	}

	// --- Lightbox -----------------------------------------------------------
	let lightbox = $state<MediaListItem | null>(null);
	let lightboxConversations = $state<MediaConversationRef[] | null>(null);
	let conversationsError = $state<string | null>(null);

	// Bumped by every open and close. A top-level tile (or a carousel swipe to
	// one) fetches its row; if the user has since opened another item, swiped
	// on, or closed the preview, that late response must not replace — or
	// reopen — what they're looking at.
	let lightboxRequest = 0;
	function showLightbox(m: MediaListItem | null) {
		lightboxRequest++;
		lightbox = m;
		if (!m) lightboxItems.clear();
	}

	/** Top-level rows fetched while the lightbox is open. Cleared on close. */
	const lightboxItems = new MediaItemCache(async (id) => {
		const res = await fetchWithTimeout(`/api/media/${id}`);
		if (!res.ok) throw new Error(await errorMessageFromResponse(res));
		return (await res.json()) as MediaListItem;
	});

	function localLightboxItem(id: string): MediaListItem | undefined {
		return (
			drillItems?.find((m) => m.id === id) ??
			(searching ? searchItems.find((m) => m.id === id) : undefined)
		);
	}

	// Runs inside MediaLightbox's prefetch effect. Untracked, or reading the
	// local lists would subscribe that effect to them, and every star toggle
	// (which rebuilds `searchItems`) would re-run it.
	function prefetchLightboxItem(id: string) {
		untrack(() => {
			if (!localLightboxItem(id)) lightboxItems.prefetch(id);
		});
	}

	// Open the lightbox for a media id. Drill/search rows are already full
	// MediaListItems (instant); a top-level grid tile carries only a thin unit,
	// so its leader is fetched — through a cache the lightbox prefetches the
	// neighbours into, so a swipe usually finds the row already here.
	async function openLightboxById(id: string) {
		const local = localLightboxItem(id) ?? lightboxItems.peek(id);
		if (local) {
			showLightbox(local);
			return;
		}
		const request = ++lightboxRequest;
		try {
			const item = await lightboxItems.load(id);
			if (request === lightboxRequest) lightbox = item;
		} catch (e) {
			if (request === lightboxRequest) {
				error = e instanceof Error ? e.message : 'Failed to open media';
			}
		}
	}

	// The carousel spans the drilled stack, the search results, or — at the top
	// level — the loaded units' leaders (Google-Photos style: one representative
	// per stack, next swipe moves to the next stack/solo).
	const toSlide = ({ id, kind, width, height }: MediaListItem) => ({ id, kind, width, height });
	const lightboxSiblings = $derived(
		drillItems
			? drillItems.map(toSlide)
			: searching
				? searchItems.map(toSlide)
				: feed.loadedLeaders(),
	);

	// Refetch the open lightbox item's conversation refs whenever it changes.
	$effect(() => {
		const id = lightbox?.id;
		if (!id) {
			lightboxConversations = null;
			conversationsError = null;
			return;
		}
		conversationsError = null;
		const requested = id;
		fetch(`/api/media/${id}/conversations`)
			.then(async (r) => {
				if (!r.ok) throw new Error(await errorMessageFromResponse(r));
				return r.json() as Promise<{ conversations: MediaConversationRef[] }>;
			})
			.then((body) => {
				if (lightbox?.id === requested) lightboxConversations = body.conversations;
			})
			.catch((e) => {
				if (lightbox?.id === requested) {
					conversationsError = e instanceof Error ? e.message : 'Failed to load conversations';
					lightboxConversations = [];
				}
			});
	});

	// --- Selection + delete -------------------------------------------------
	let selectMode = $state(false);
	let selected = $state<Set<string>>(new Set());
	let bulkDeleting = $state(false);
	const selectedCount = $derived(selected.size);

	function enterSelectMode() {
		selectMode = true;
		selected = new Set();
		showLightbox(null);
	}
	function exitSelectMode() {
		selectMode = false;
		selected = new Set();
	}
	function toggleSelected(id: string) {
		const next = new Set(selected);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		selected = next;
	}

	// A delete shifts the whole layout (counts change), so refresh the top-level
	// feed. If drilled in, re-resolve the open stack against the deletion rather
	// than blindly re-opening with the stale unit: deleting a prompt run's leader
	// re-keys the run (`p:<leaderId>`), so re-opening with the old key would fetch
	// an empty set and strand a phantom stack. `drillItems` already holds the full
	// member set, so the survivors are known without a refetch.
	//
	// Ranked search renders `searchItems`, not the feed, so there the deleted rows
	// are dropped locally (which also corrects the "N results" count) and the
	// browse feed nobody is looking at is left alone.
	async function refreshAfterMutation(deleted: Set<string>) {
		if (searching) {
			if (deleted.size > 0) searchItems = searchItems.filter((m) => !deleted.has(m.id));
			return;
		}
		await reloadFeed();
		if (!drillUnit) return;
		// Nothing left the library, so there is no survivor set to re-derive — and
		// re-deriving one anyway would read `drillItems` before its fetch has landed
		// and close the drill on an empty array. (Reachable only via the favorites
		// re-star path, which passes an empty set.)
		if (deleted.size === 0) return;
		const survivors = (drillItems ?? []).filter((m) => !deleted.has(m.id));
		if (survivors.length === 0) {
			// The whole stack is gone — return to the gallery (restores saved scroll).
			closeDrill();
			return;
		}
		// Re-anchor: a conversation stack keeps its stable id key; a prompt run
		// re-keys to its newest surviving member.
		const leader = survivors[0];
		drillItems = survivors;
		drillUnit = {
			...drillUnit,
			key: drillUnit.groupKind === 'conversation' ? drillUnit.key : promptRunKey(leader.id),
			leaderId: leader.id,
			leaderKind: leader.kind,
			memberCount: survivors.length,
			label:
				drillUnit.groupKind === 'conversation'
					? drillUnit.label
					: (leader.originalPrompt ?? leader.promptExcerpt ?? 'Untitled'),
		};
	}

	async function deleteOne(id: string) {
		if (deletingId) return;
		const ok = await confirmDialog.ask({
			title: 'Delete this media?',
			message: 'It stays in Recently deleted for 30 days.',
		});
		if (!ok) return;
		deletingId = id;
		error = null;
		try {
			const res = await fetch(`/api/media/${id}`, { method: 'DELETE' });
			if (!res.ok && res.status !== 404) throw new Error(await errorMessageFromResponse(res));
			lightboxItems.delete(id);
			if (lightbox?.id === id) showLightbox(null);
			await refreshAfterMutation(new Set([id]));
		} catch (e) {
			error = e instanceof Error ? e.message : 'Failed to delete';
		} finally {
			deletingId = null;
		}
	}

	let favoritingId = $state<string | null>(null);

	/** Star / unstar one item from the lightbox.
	 *
	 * Optimistic, unlike the model-favorites star (which re-reads `data.prefs`):
	 * a re-read isn't cheap in general. In search mode the page load is a
	 * ranked search of up to 150 items plus a query embedding, so an
	 * `invalidate` to move one star would redo it, and a feed reseed is two
	 * more round trips for a badge. So the local copies flip
	 * immediately and revert on failure. (A star doesn't invalidate the server's
	 * memo for an UNFILTERED view — see `galleryUserFingerprint`'s split — so the
	 * reseed this avoids is a round trip, not an O(library) restack. It is one
	 * when the Favorites filter is on, which is the branch below that reseeds on
	 * purpose.)
	 *
	 * The three item lists are separate copies of the same rows (lightbox, drill
	 * members, search results), so each is patched; the grid tile's badge is
	 * patched through the feed.
	 *
	 * Exception: with the Favorites filter on, the toggle changes what the filtered
	 * library *contains*, which no local badge patch can express — so browse reseeds
	 * and re-reads its load (only the memoized Model facets there), and search
	 * drops the row. A failure in that refresh doesn't revert the star: the save
	 * already landed.
	 */
	async function toggleFavorite(id: string, next: boolean) {
		if (favoritingId) return;
		const unitKey = drillUnit ? drillUnit.key : feed.unitKeyForLeader(id);
		const applyLocal = (value: boolean) => {
			if (lightbox?.id === id) lightbox = { ...lightbox, favorite: value };
			if (drillItems)
				drillItems = drillItems.map((m) => (m.id === id ? { ...m, favorite: value } : m));

			searchItems = searchItems.map((m) => (m.id === id ? { ...m, favorite: value } : m));
			lightboxItems.patch(id, { favorite: value });
		};
		favoritingId = id;
		error = null;
		applyLocal(next);
		if (unitKey) feed.patchUnitFavorite(unitKey, next ? 1 : -1);
		let saved = false;
		try {
			const res = await fetch(`/api/media/${id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ favorite: next }),
			});
			if (!res.ok) throw new Error(await errorMessageFromResponse(res));
			saved = true;
			// With the filter on, the item's membership in the *filtered* library just
			// changed — in whichever direction — so the view showing it has to be
			// rebuilt. Browse and search render different things and rebuild differently.
			if (data.favorite) {
				if (searching) {
					// Ranked search renders `searchItems`; the browse feed behind it isn't on
					// screen, so reseeding it would refresh a view nobody is looking at. An
					// unstar leaves the filtered result set, so drop the row — which also
					// corrects the "N results" count, since that reads this array's length.
					// A re-star is not re-inserted: its rank is the server's to decide, and
					// guessing a position would be a worse lie than leaving it out until the
					// next query. The open lightbox's star stays truthful either way.
					if (!next) searchItems = searchItems.filter((m) => m.id !== id);
				} else {
					// An unstar drops the item from the grid; a re-star has to put it back —
					// that's the obvious undo, with the lightbox still open on the item, and
					// skipping it leaves the row starred on the server but missing from the
					// grid until a manual reload. Only the unstar names an id, since nothing
					// leaves the library on a re-star.
					//
					// TODO: Known gap while DRILLED IN: `refreshAfterMutation` was written for
					// hard-delete, so it rebuilds `drillItems` by *filtering* the local array
					// — it can remove a member but never re-add one. Unstar then re-star the
					// same item inside an open stack and the grid behind the lightbox is
					// correct while that stack's member list stays one short until you leave
					// and re-enter it. Restoring it properly needs a member refetch, and the
					// unit's key may itself have re-anchored in between (a prompt run is keyed
					// off its filtered leader), so it is not a one-liner; left as-is
					// deliberately rather than papered over.
					await refreshAfterMutation(next ? new Set<string>() : new Set([id]));
					// Re-read the page load so the Model dropdown's favorites-narrowed counts
					// follow the toggle (otherwise it can offer a model whose filtered result
					// is now empty). Cheap: browse mode's load is just the memoized facets,
					// and the reload effect keys on `browseFilterKey`, so a replaced `data`
					// with the same filters doesn't reseed the feed again.
					await invalidate('app:gallery');
				}
			}
		} catch (e) {
			if (!saved) {
				applyLocal(!next);
				if (unitKey) feed.patchUnitFavorite(unitKey, next ? -1 : 1);
			}
			error = e instanceof Error ? e.message : 'Failed to update favorite';
		} finally {
			favoritingId = null;
		}
	}

	let settingAvatar = $state(false);

	/** Make `mediaId` the avatar of preset `customModelId`.
	 *
	 * Re-reads through `invalidate('app:conversations')` rather than patching
	 * `data.customModels` locally: the layout owns that list, and a local edit
	 * would drift from what every other surface (chat bubbles, /settings/models)
	 * reads. Only the layout re-runs: this page's load doesn't `await parent()`. */
	async function setAvatar(
		target: { kind: 'preset' | 'conversation'; id: string },
		mediaId: string,
	) {
		if (settingAvatar) return;
		// The gallery only ever offers presets — it has no conversation in scope —
		// but the callback shape is shared with the chat surface, so route on kind
		// rather than assuming.
		if (target.kind !== 'preset') return;
		settingAvatar = true;
		error = null;
		try {
			const res = await fetch(`/api/custom-models/${target.id}/avatar`, {
				method: 'PUT',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ mediaId }),
			});
			if (!res.ok) throw new Error(await errorMessageFromResponse(res));
			const name = data.customModels.find((c: CustomModelSummary) => c.id === target.id)?.name;
			await invalidate('app:conversations');
			toast.success(name ? `Avatar set for ${name}` : 'Avatar set');
		} catch (e) {
			error = e instanceof Error ? e.message : 'Failed to set avatar';
		} finally {
			settingAvatar = false;
		}
	}

	async function deleteSelected() {
		if (bulkDeleting || selected.size === 0) return;
		const count = selected.size;
		const ok = await confirmDialog.ask({
			title: count === 1 ? 'Delete 1 item?' : `Delete ${count} items?`,
			message: 'They stay in Recently deleted for 30 days.',
		});
		if (!ok) return;
		bulkDeleting = true;
		error = null;
		try {
			const ids = Array.from(selected);
			const res = await fetch('/api/media/bulk-delete', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ ids }),
			});
			if (!res.ok) throw new Error(await errorMessageFromResponse(res));
			exitSelectMode();
			await refreshAfterMutation(new Set(ids));
		} catch (e) {
			error = e instanceof Error ? e.message : 'Failed to delete';
		} finally {
			bulkDeleting = false;
		}
	}

	// --- Timeline rail ------------------------------------------------------
	const months = $derived(feed.layout ? monthTicksFromLayout(feed.layout.days) : []);
	let activeSectionKey = $state<string | null>(null);

	// One zero-height anchor per section, sitting where its header would be if it
	// weren't sticky; every one stays mounted (only tiles are windowed), so the
	// rail can measure any of them. Not the headers themselves: they share one
	// scroll container, so every header already scrolled past is pinned at the
	// same top, and a jump back or the active-month highlight can't tell them
	// apart.
	const sectionAnchors = new Map<string, HTMLElement>();
	// An attachment: a changed `key` re-runs it, and the returned teardown drops
	// the old entry first, so re-keying the map falls out of the normal lifecycle.
	function registerSection(key: string) {
		return (node: HTMLElement) => {
			sectionAnchors.set(key, node);
			return () => sectionAnchors.delete(key);
		};
	}

	function jumpToMonth(key: string) {
		if (!scrollContainer) return;
		if (key === months[0]?.key) {
			scrollContainer.scrollTop = 0;
			return;
		}
		// Every month's anchor is mounted, so a jump is a pure scroll to it — no
		// data re-anchoring (the demand loader fills the range as it lands).
		for (const [sectionKey, el] of sectionAnchors) {
			if (sectionKey.slice(0, 7) === key) {
				scrollContainer.scrollTop +=
					el.getBoundingClientRect().top - scrollContainer.getBoundingClientRect().top;
				return;
			}
		}
	}

	let activeRaf = 0;
	function scheduleActiveUpdate() {
		if (activeRaf) return;
		activeRaf = requestAnimationFrame(() => {
			activeRaf = 0;
			if (scrollContainer) scrollTop = scrollContainer.scrollTop;
			updateActiveSection();
		});
	}
	// The active month is the last one whose anchor has reached the top — except
	// at the very bottom, where a short oldest month can never get there, so a
	// jump to it would otherwise light up the month above.
	function updateActiveSection() {
		if (!scrollContainer) return;
		const { scrollTop: y, clientHeight, scrollHeight } = scrollContainer;
		if (months.length > 0 && y > 0 && y + clientHeight >= scrollHeight - 1) {
			activeSectionKey = months[months.length - 1].key;
			return;
		}
		const top = scrollContainer.getBoundingClientRect().top;
		let best: { key: string; delta: number } | null = null;
		for (const [key, el] of sectionAnchors) {
			const delta = el.getBoundingClientRect().top - top;
			if (delta <= 1 && (!best || delta > best.delta)) best = { key, delta };
		}
		activeSectionKey = (best?.key ?? months[0]?.key ?? null)?.slice(0, 7) ?? null;
	}

	// --- Grid virtualization (windowing) ------------------------------------
	// Only the rows near the viewport render; the rest are reserved as padding on
	// each section's grid. Pure arithmetic because every tile is a constant height
	// (caption overlay + aspect-square). See #lib/gallery-window.
	let scrollContainer = $state<HTMLElement | null>(null);
	let gridMetrics = $state<WindowConstants | null>(null);
	let scrollTop = $state(0);
	let viewportH = $state(0);
	const OVERSCAN_PX = 800;
	// Before geometry is measured, render a small probe from the first section so
	// there's a tile to measure without laying out the whole library.
	const PREMEASURE_CAP = 24;

	function measureGrid() {
		const el = scrollContainer;
		if (!el) return;
		viewportH = el.clientHeight;
		const tiles = el.querySelectorAll<HTMLElement>('[data-tile]');
		if (tiles.length === 0) return;
		const ul = tiles[0].parentElement;
		if (!ul) return;
		const cs = getComputedStyle(ul);
		const cols = cs.gridTemplateColumns.split(' ').filter(Boolean).length || 1;
		const firstRect = tiles[0].getBoundingClientRect();
		const tileH = firstRect.height;
		let rowPitch = tileH + parseFloat(cs.rowGap || '0');
		const nextRowTile = tiles[cols];
		if (nextRowTile && nextRowTile.parentElement === ul) {
			rowPitch = nextRowTile.getBoundingClientRect().top - firstRect.top;
		}
		// Header→grid distance from the header's intrinsic box (offsetHeight + its
		// bottom margin) — NOT a rect delta, which a sticky-pinned header corrupts.
		let headerH = 0;
		const header = el.querySelector<HTMLElement>('[data-section-header]');
		if (header) {
			headerH = header.offsetHeight + parseFloat(getComputedStyle(header).marginBottom || '0');
		}
		if (rowPitch <= 0 || tileH <= 0) return;
		const next: WindowConstants = { cols, rowPitch, tileH, headerH };
		const p = gridMetrics;
		if (
			p &&
			p.cols === cols &&
			p.rowPitch === rowPitch &&
			p.tileH === tileH &&
			p.headerH === headerH
		) {
			return;
		}
		gridMetrics = next;
	}

	$effect(() => {
		const el = scrollContainer;
		if (!el) return;
		measureGrid();
		const ro = new ResizeObserver(() => measureGrid());
		ro.observe(el);
		return () => ro.disconnect();
	});

	// Re-measure after the rendered structure changes shape.
	$effect(() => {
		void searching;
		void drillUnit;
		void granularity;
		void feed.totalUnits;
		void (drillItems?.length ?? 0);
		void searchItems.length;
		if (scrollContainer) void tick().then(measureGrid);
	});

	// Quantized scroll position, not the raw one.
	//
	// This object is a fresh literal, so it's never `===`-equal to the previous
	// value and every downstream derived recomputes — `sectionWindows` (O(sections)
	// plus a new array), the demand-load effect, and one derived + one
	// `unitIndices` allocation per section. `scrollTop` is written every rAF while
	// scrolling, so at `granularity='day'` on a large library (a section per day
	// with media — hundreds) that's thousands of reactive units per frame.
	//
	// Rounding to a step well inside OVERSCAN_PX means the windows only recompute
	// once the view has actually moved a meaningful distance; the overscan absorbs
	// the error, so nothing can scroll into view unrendered.
	const VIEWPORT_QUANTUM_PX = 100;
	const quantizedScrollTop = $derived(
		Math.round(scrollTop / VIEWPORT_QUANTUM_PX) * VIEWPORT_QUANTUM_PX,
	);
	const viewport = $derived({
		scrollTop: quantizedScrollTop,
		viewportH,
		overscanPx: OVERSCAN_PX,
	});

	// Per-section windows for the browse grid.
	const sectionWindows = $derived(
		gridMetrics && viewportH > 0
			? computeSectionWindows(sectionUnitCounts, gridMetrics, viewport)
			: null,
	);

	// A window over a flat (section-less) list — search + drill-in.
	function flatWindow(count: number) {
		if (!gridMetrics || viewportH === 0) return null;
		return computeSectionWindows([count], gridMetrics, viewport)[0];
	}

	// The global unit indices to render for a browse section: the windowed slice,
	// or (pre-measure) a bounded probe from the first section only.
	function unitIndices(
		section: { startIndex: number; unitCount: number },
		i: number,
		win: { firstUnit: number; unitEnd: number } | null,
	): number[] {
		if (win) return range(section.startIndex + win.firstUnit, section.startIndex + win.unitEnd);
		if (i !== 0) return [];
		const n = Math.min(section.unitCount, PREMEASURE_CAP);
		return range(section.startIndex, section.startIndex + n);
	}

	function range(a: number, b: number): number[] {
		const n = Math.max(0, b - a);
		return Array.from({ length: n }, (_, k) => a + k);
	}

	// Demand-load the visible unit ranges as the window moves.
	$effect(() => {
		if (searching || drillUnit) return;
		const wins = sectionWindows;
		if (!wins) return;
		for (let i = 0; i < sections.length; i++) {
			const w = wins[i];
			const s = sections[i];
			if (w && w.rowCount > 0)
				feed.ensureRange(s.startIndex + w.firstUnit, s.startIndex + w.unitEnd);
		}
	});

	// Content/empty state per mode.
	const isEmpty = $derived(
		searching
			? searchItems.length === 0
			: drillUnit
				? drillItems?.length === 0
				: feed.totalUnits === 0,
	);
	const hasContent = $derived(
		searching
			? searchItems.length > 0
			: drillUnit
				? (drillItems?.length ?? 0) > 0
				: feed.totalUnits > 0,
	);

	const loadedCount = $derived(
		searching ? searchItems.length : drillUnit ? (drillItems?.length ?? 0) : feed.totalUnits,
	);
</script>

<div class="flex h-full flex-col overflow-hidden">
	<header class="flex shrink-0 items-center justify-between gap-3 px-4 py-3">
		<div class="flex min-w-0 items-center gap-2">
			{#if drillUnit}
				<button
					type="button"
					onclick={closeDrill}
					class="-ml-1 flex shrink-0 items-center gap-1 rounded-md px-2 py-1.5 text-sm transition hover:bg-surface-raised"
					aria-label="Back to gallery"
				>
					<ChevronLeft size={18} />
					Back
				</button>
				<h1 class="truncate text-lg font-semibold tracking-tight">{drillUnit.label}</h1>
				<span class="shrink-0 text-xs text-fg-muted">{drillUnit.memberCount}</span>
				{#if drillLoading}
					<span class="shrink-0 text-xs text-fg-subtle">updating…</span>
				{:else if drillError}
					<span class="shrink-0 text-xs text-danger-fg" title={drillError}>partial</span>
				{/if}
			{:else}
				<h1 class="text-lg font-semibold tracking-tight">Gallery</h1>
			{/if}
		</div>
		<div class="flex flex-wrap items-center gap-2 text-xs sm:justify-end">
			{#if selectMode}
				<span class="text-fg-muted">
					{selectedCount === 0 ? 'Select items' : `${selectedCount} selected`}
				</span>
				<button
					type="button"
					onclick={deleteSelected}
					disabled={bulkDeleting || selectedCount === 0}
					class="inline-flex h-8 items-center rounded-md btn-danger px-3 transition disabled:opacity-40"
				>
					{bulkDeleting ? 'Deleting…' : 'Delete'}
				</button>
				<button
					type="button"
					onclick={exitSelectMode}
					disabled={bulkDeleting}
					class="inline-flex h-8 items-center rounded-md border border-border-strong bg-surface-panel px-3 transition hover:bg-surface-raised disabled:opacity-40"
				>
					Cancel
				</button>
			{:else}
				{#snippet kindFacet()}
					<div
						class="inline-flex overflow-hidden rounded-md border border-border-strong"
						role="group"
						aria-label="Filter by media kind"
					>
						{#each [
							{ k: null, label: 'All' },
							{ k: 'image', label: 'Images' },
							{ k: 'video', label: 'Videos' },
						] as { k, label }, i (label)}
							{const active = $derived(kindFilter === k)}
							<button
								type="button"
								onclick={() => setKind(k as 'image' | 'video' | null)}
								aria-pressed={active}
								class="px-3 py-1.5 transition {i > 0 ? 'border-l border-border-strong' : ''} {active
									? 'bg-surface-inverse text-fg-inverse'
									: 'bg-surface-panel hover:bg-surface-raised'}"
							>
								{label}
							</button>
						{/each}
					</div>
				{/snippet}
				{#snippet favoriteFacet(compact: boolean)}
					<!--
						A toggle, not a third value in the kind group: it ANDs with kind and
						model rather than replacing either, and the filled star reads as
						on/off the way the lightbox's does. Always visible (no `can-hover:`
						fade) — it's a toolbar peer, and hiding a filter until hover would
						leave it unreachable on touch. Unlike kind/model it stays in the bar
						on mobile too (icon-only, sized like the search button): looking at
						your favorites is far more common than narrowing by type or model.
						The compact form keeps the "Favorites" accessible name via aria-label.
						Neutral like its toolbar peers until on, then the lightbox's filled
						accent star (plus an accent border) rather than the kind/model facets'
						inverse fill — the accent color means "favorite" everywhere else.
					-->
					<button
						type="button"
						onclick={() => setFavorite(!data.favorite)}
						aria-pressed={data.favorite}
						aria-label={compact ? 'Favorites' : undefined}
						title={data.favorite ? 'Showing favorites only' : 'Show favorites only'}
						class="inline-flex items-center rounded-md border transition {compact
							? 'h-8 justify-center px-1.5'
							: 'gap-1.5 px-3 py-1.5'} bg-surface-panel hover:bg-surface-raised {data.favorite
							? 'border-favorite'
							: 'border-border-strong'}"
					>
						<Star
							size={compact ? 16 : 14}
							strokeWidth={2.25}
							class={data.favorite ? 'text-favorite' : 'text-fg-secondary'}
							fill={data.favorite ? 'currentColor' : 'none'}
						/>
						{#if !compact}
							Favorites
						{/if}
					</button>
				{/snippet}
				{#snippet modelFacet()}
					{#if modelOptions.length >= 2 || data.model != null}
						{const modelActive = $derived(data.model != null)}
						<select
							value={data.model ?? ''}
							onchange={(e) => setModel(e.currentTarget.value || null)}
							title="Filter by model"
							aria-label="Filter by model"
							class="max-w-[12rem] rounded-md border px-3 py-1.5 transition {modelActive
								? 'border-surface-inverse bg-surface-inverse text-fg-inverse'
								: 'border-border-strong bg-surface-panel hover:bg-surface-raised'}"
						>
							<option value="">All models</option>
							{#each modelOptions as f (f.value)}
								<option value={f.value}>{f.label} ({f.count})</option>
							{/each}
						</select>
					{/if}
				{/snippet}
				{#if !drillUnit}
					{#if searchExpanded}
						<!-- w-32 on mobile is a width budget: title + open box + Favorites +
						     View options + Select must fit one row at 360px (w-40 wraps).
						     Recently deleted hides while this is open; it doesn't fit either. -->
						<div class="relative">
							<input
								type="search"
								bind:this={searchInput}
								bind:value={queryText}
								oninput={onQueryInput}
								onblur={onSearchBlur}
								placeholder="Search…"
								aria-label="Search prompts"
								class="h-8 w-32 rounded-md border border-border-strong bg-surface-panel px-3 pr-7 text-base leading-4 transition focus:border-border-focus focus:outline-none sm:w-52 sm:text-xs"
							/>
							{#if queryText}
								<button
									type="button"
									onclick={clearQuery}
									aria-label="Clear search"
									class="absolute top-1/2 right-1.5 -translate-y-1/2 px-1 text-fg-muted transition hover:text-fg-default"
								>
									×
								</button>
							{/if}
						</div>
					{:else}
						<button
							type="button"
							onclick={openSearch}
							aria-label="Search prompts"
							title="Search prompts"
							class="flex h-8 items-center justify-center rounded-md border border-border-strong bg-surface-panel px-1.5 text-fg-secondary transition hover:bg-surface-raised"
						>
							<Search size={16} />
						</button>
					{/if}
					<!-- Kind + model facets: inline on desktop; on mobile they move into the
					     View popover below to keep the bar to a single row. Favorites stays
					     in the bar at both widths, icon-only on mobile. -->
					<div class="contents sm:hidden">
						{@render favoriteFacet(true)}
					</div>
					<div class="hidden sm:contents">
						{@render kindFacet()}
						{@render favoriteFacet(false)}
						{@render modelFacet()}
					</div>
					<!-- A link, not a toggle: unlike everything around it, this leaves the
					     list for a different one, so it doesn't belong in View options
					     with the settings for this one. Kept away from Select, where a
					     trash can would read as "delete the selection". Hidden on mobile
					     while searching — the one state the 360px bar can't fit it — and
					     shown with an empty library, which is exactly when you'd look. -->
					<a
						href={resolve('gallery/trash')}
						aria-label="Recently deleted"
						title="Recently deleted"
						class="{searchExpanded
							? 'hidden sm:flex'
							: 'flex'} items-center justify-center rounded-md border border-border-strong bg-surface-panel p-1.5 text-fg-secondary transition hover:bg-surface-raised"
					>
						<Trash2 size={16} />
					</a>
					<Popover.Root>
						<Popover.Trigger
							aria-label="View options"
							title="View options"
							class="relative flex items-center justify-center rounded-md border border-border-strong bg-surface-panel p-1.5 text-fg-secondary transition hover:bg-surface-raised {searching
								? 'sm:hidden'
								: ''}"
						>
							<SlidersHorizontal size={16} />
							{#if !searching && viewNonDefault}
								<span
									class="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-warning ring-2 ring-surface-panel"
									aria-hidden="true"
								></span>
							{:else if filterActive}
								<span
									class="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-warning ring-2 ring-surface-panel sm:hidden"
									aria-hidden="true"
								></span>
							{/if}
						</Popover.Trigger>
						<Popover.Portal>
							<Popover.Content
								sideOffset={6}
								align="end"
								avoidCollisions
								collisionPadding={{ top: 60, right: 12, bottom: 12, left: 12 }}
								class="z-overlay flex w-72 flex-col gap-1 rounded-lg border border-border surface-glass gs-pop p-2 text-sm shadow-lg"
							>
								<!-- Filter section: mobile only (desktop shows these inline). -->
								<div class="flex flex-col gap-1 sm:hidden">
									<div class="px-2 pt-1 text-xs font-medium tracking-wide text-fg-muted uppercase">
										Filter
									</div>
									<div class="flex items-center justify-between gap-3 p-2">
										<span class="font-medium text-fg">Type</span>
										{@render kindFacet()}
									</div>
									{#if modelOptions.length >= 2 || data.model != null}
										<div class="flex items-center justify-between gap-3 p-2">
											<span class="font-medium text-fg">Model</span>
											{@render modelFacet()}
										</div>
									{/if}
									{#if !searching}
										<div class="mt-1 border-t border-border"></div>
										<div
											class="px-2 pt-1 text-xs font-medium tracking-wide text-fg-muted uppercase"
										>
											View
										</div>
									{/if}
								</div>
								{#if !searching}
									<label
										class="flex cursor-pointer items-center justify-between gap-3 rounded-md p-2 transition hover:bg-surface-raised"
									>
										<span class="font-medium text-fg">Stack related media</span>
										<Switch.Root
											checked={stacking}
											onCheckedChange={(c) => (stacking = c)}
											aria-label="Stack"
											class="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition data-[state=checked]:bg-surface-inverse data-[state=unchecked]:bg-surface-sunken focus-visible:ring-2 focus-visible:ring-border-focus focus-visible:ring-offset-2 focus-visible:ring-offset-surface-panel focus-visible:outline-none"
										>
											<Switch.Thumb
												class="block h-4 w-4 translate-x-0.5 rounded-full bg-surface-panel shadow-sm transition data-[state=checked]:translate-x-[1.125rem]"
											/>
										</Switch.Root>
									</label>
									<div
										class="flex items-center justify-between gap-3 p-2"
										role="group"
										aria-label="Date grouping granularity"
									>
										<span class="font-medium text-fg">Group by</span>
										<div
											class="inline-flex overflow-hidden rounded-md border border-border-strong text-xs"
										>
											{#each [
												{ g: 'day', label: 'Day' },
												{ g: 'month', label: 'Month' },
											] as { g, label }, i (g)}
												{const active = $derived(granularity === g)}
												<button
													type="button"
													onclick={() => (granularity = g as Granularity)}
													aria-pressed={active}
													class="px-3 py-1.5 transition {i > 0
														? 'border-l border-border-strong'
														: ''} {active
														? 'bg-surface-inverse text-fg-inverse'
														: 'bg-surface-panel hover:bg-surface-raised'}"
												>
													{label}
												</button>
											{/each}
										</div>
									</div>
								{/if}
							</Popover.Content>
						</Popover.Portal>
					</Popover.Root>
				{/if}
				{#if hasContent}
					<button
						type="button"
						onclick={enterSelectMode}
						aria-label="Select items"
						title="Select"
						class="flex items-center justify-center rounded-md border border-border-strong bg-surface-panel p-1.5 text-fg-secondary transition hover:bg-surface-raised"
					>
						<SquareCheck size={16} />
					</button>
				{/if}
			{/if}
		</div>
	</header>

	<div class="relative flex-1 overflow-hidden">
		<div
			bind:this={scrollContainer}
			onscroll={scheduleActiveUpdate}
			data-loaded-count={loadedCount}
			class="h-full overflow-y-auto pt-4 pb-4 pl-4 {!drillUnit && months.length > 1
				? 'pr-9'
				: 'pr-4'}"
		>
			{#if !searching && !drillUnit && browseLoading}
				<!-- Browse isn't SSR'd (tz-dependent buckets), so cover the initial
				     layout round-trip with a skeleton instead of a false empty state. -->
				<ul
					class="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6"
					aria-hidden="true"
				>
					{#each range(0, 18) as i (i)}
						<li class="panel-card aspect-square w-full animate-pulse"></li>
					{/each}
				</ul>
			{:else if isEmpty}
				<div class="flex h-full flex-col items-center justify-center text-center">
					{#if searching}
						<p class="text-sm text-fg-muted">No results for "{data.q}".</p>
						<p class="mt-1 text-xs text-fg-subtle">Try different or fewer words.</p>
					{:else}
						<p class="text-sm text-fg-muted">No media yet.</p>
						<p class="mt-1 text-xs text-fg-subtle">
							Generated images and videos from your chats appear here.
						</p>
					{/if}
				</div>
			{:else}
				<!-- A single media tile from a full MediaListItem — shared by search +
				     drill-in. Grid tiles use the /thumbnail variant (512px long side,
				     sharp for images and ffmpeg for video, disk-cached), not the
				     full-resolution /content the lightbox pulls. -->
				{#snippet mediaTile(m: MediaListItem)}
					{const isSelected = $derived(selectMode && selected.has(m.id))}
					<GalleryTile
						thumbnailSrc="/api/media/{m.id}/thumbnail"
						kind={m.kind === 'video' ? 'video' : 'image'}
						alt={m.promptExcerpt ?? (m.kind === 'video' ? 'Generated video' : 'Generated image')}
						caption={m.promptExcerpt}
						favorite={m.favorite}
						showCheck={selectMode}
						selected={isSelected}
						ariaLabel={selectMode
							? isSelected
								? `Deselect ${m.kind}`
								: `Select ${m.kind}`
							: `Open ${m.kind}${m.favorite ? ', favorite' : ''} ${m.promptExcerpt ?? ''}`}
						ariaPressed={selectMode ? isSelected : undefined}
						onActivate={() => (selectMode ? toggleSelected(m.id) : showLightbox(m))}
					>
						{#snippet action()}
							{#if !selectMode}
								{@render deleteAction(m.id)}
							{/if}
						{/snippet}
					</GalleryTile>
				{/snippet}

				<!-- The hover-revealed delete in a tile's top-left corner (select mode shows
				     the check mark there instead). -->
				{#snippet deleteAction(id: string)}
					<button
						type="button"
						onclick={() => deleteOne(id)}
						disabled={deletingId === id}
						class="absolute left-1.5 top-1.5 rounded bg-danger-emphasis/90 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-danger-fg transition can-hover:opacity-0 group-hover:opacity-100 hover:bg-danger-emphasis focus-visible:opacity-100 disabled:opacity-50"
						aria-label="Delete this media"
						title="Delete"
					>
						{deletingId === id ? '…' : '×'}
					</button>
				{/snippet}

				<!-- A solo grid tile from a thin unit (top-level browse). Same visual as
				     mediaTile, but built from the unit's leader + it fetches the full item
				     lazily when opened. -->
				{#snippet unitTile(u: GalleryUnit)}
					{const isSelected = $derived(selectMode && selected.has(u.leaderId))}
					<GalleryTile
						thumbnailSrc="/api/media/{u.leaderId}/thumbnail"
						kind={u.leaderKind === 'video' ? 'video' : 'image'}
						alt={u.excerpt ?? (u.leaderKind === 'video' ? 'Generated video' : 'Generated image')}
						caption={u.excerpt}
						favorite={u.favoriteCount > 0}
						showCheck={selectMode}
						selected={isSelected}
						ariaLabel={selectMode
							? isSelected
								? `Deselect ${u.leaderKind}`
								: `Select ${u.leaderKind}`
							: `Open ${u.leaderKind}${u.favoriteCount > 0 ? ', favorite' : ''} ${u.excerpt ?? ''}`}
						ariaPressed={selectMode ? isSelected : undefined}
						onActivate={() =>
							selectMode ? toggleSelected(u.leaderId) : openLightboxById(u.leaderId)}
					>
						{#snippet action()}
							{#if !selectMode}
								{@render deleteAction(u.leaderId)}
							{/if}
						{/snippet}
					</GalleryTile>
				{/snippet}

				<!-- A stack card: a 2×2 collage of the newest members + a "+N" cell.
				     Clicking drills into the stack. -->
				{#snippet unitCard(u: GalleryUnit)}
					{const previews = $derived(u.memberCount > 4 ? u.previews.slice(0, 3) : u.previews)}
					{const remaining = $derived(u.memberCount - previews.length)}
					<li
						data-tile
						class="group relative overflow-hidden rounded-lg border border-border bg-surface-raised transition hover:border-border-focus"
					>
						<button
							type="button"
							onclick={() => openStack(u)}
							class="block w-full"
							aria-label={`Open stack: ${u.label} (${u.memberCount} items${
								u.favoriteCount > 0
									? `, ${u.favoriteCount} favorite${u.favoriteCount === 1 ? '' : 's'}`
									: ''
							})`}
						>
							<div class="relative aspect-square w-full overflow-hidden bg-surface-panel">
								<div class="grid h-full w-full grid-cols-2 grid-rows-2 gap-px">
									{#each previews as p (p.id)}
										<div class="relative overflow-hidden bg-surface-panel">
											{#if p.kind === 'image'}
												<img
													src="/api/media/{p.id}/thumbnail"
													alt=""
													loading="lazy"
													class="h-full w-full object-cover"
												/>
											{:else}
												<!-- A tile never plays, so its poster is all it needs: an <img> skips
												     the media element and its decoder. The badge marks it a video. -->
												<img
													src="/api/media/{p.id}/thumbnail"
													alt=""
													loading="lazy"
													class="h-full w-full object-cover"
												/>
											{/if}
										</div>
									{/each}
									{#if remaining > 0}
										<div
											class="flex items-center justify-center bg-surface-inverse/80 text-sm font-semibold text-fg-inverse"
										>
											+{remaining}
										</div>
									{/if}
								</div>
								<GalleryCornerBadges starred={u.favoriteCount > 0} isVideo={false} />
								<div
									class="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/60 to-transparent px-2 pb-1.5 pt-8 text-white"
								>
									<div class="truncate text-left text-xs">{u.label}</div>
									<div class="text-left text-[10px] text-white/80">
										{u.memberCount} item{u.memberCount === 1 ? '' : 's'}
									</div>
								</div>
							</div>
						</button>
					</li>
				{/snippet}

				<!-- A not-yet-loaded unit: an empty box that reserves the tile's constant
				     height until its demand-load lands. Carries data-tile so measurement
				     works even when only placeholders are on screen. -->
				{#snippet placeholderTile()}
					<li
						data-tile
						class="relative overflow-hidden rounded-lg border border-border bg-surface-raised"
						aria-hidden="true"
					>
						<div class="aspect-square w-full animate-pulse bg-surface-panel"></div>
					</li>
				{/snippet}

				<!-- A sticky time header, preceded by the anchor `registerSection` tracks for
				     quick-jump scroll-to + active-month highlighting. `-top-4` cancels the
				     scroll container's `pt-4` so it pins flush. -->
				{#snippet sectionHeader(label: string, key: string)}
					<div {@attach registerSection(key)} aria-hidden="true"></div>
					<h2
						data-section-header
						class="sticky -top-4 z-10 -mx-4 mb-3 bg-surface px-4 py-2 text-sm font-semibold text-fg-secondary"
					>
						{label}
					</h2>
				{/snippet}

				{#if searching}
					<!-- Search: a flat grid, relevance- or newest-ordered (no date sections). Windowed as
					     a single section. -->
					{const win = $derived(flatWindow(searchItems.length))}
					<!-- The sort sits on the results line rather than in View options: it is
					     the one control that explains the order you're looking at, and the
					     toolbar has no room for it at 360px. -->
					<div class="mb-3 flex items-center justify-between gap-3">
						<p class="min-w-0 truncate text-xs text-fg-muted">
							{searchItems.length} result{searchItems.length === 1 ? '' : 's'} for "{data.q}"
						</p>
						{#if searchItems.length > 1}
							<div
								class="inline-flex shrink-0 overflow-hidden rounded-md border border-border-strong text-xs"
								role="group"
								aria-label="Sort results"
							>
								{#each [
									{ s: 'relevance', label: 'Relevance' },
									{ s: 'newest', label: 'Newest' },
								] as { s, label }, i (s)}
									{const active = $derived(searchSort === s)}
									<button
										type="button"
										onclick={() => setSearchSort(s as 'relevance' | 'newest')}
										aria-pressed={active}
										class="px-2.5 py-1 transition {i > 0
											? 'border-l border-border-strong'
											: ''} {active
											? 'bg-surface-inverse text-fg-inverse'
											: 'bg-surface-panel hover:bg-surface-raised'}"
									>
										{label}
									</button>
								{/each}
							</div>
						{/if}
					</div>
					<ul
						class="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6"
						style={win ? `padding-top:${win.padTop}px;padding-bottom:${win.padBottom}px` : ''}
					>
						{#each win ? searchItems.slice(win.firstUnit, win.unitEnd) : searchItems as m (m.id)}
							{@render mediaTile(m)}
						{/each}
					</ul>
				{:else if drillUnit}
					<!-- Drill-in: this stack's members (no date sections). -->
					{const drilled = $derived(drillItems ?? [])}
					{const win = $derived(flatWindow(drilled.length))}
					<ul
						class="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6"
						style={win ? `padding-top:${win.padTop}px;padding-bottom:${win.padBottom}px` : ''}
					>
						{#each win ? drilled.slice(win.firstUnit, win.unitEnd) : drilled as m (m.id)}
							{@render mediaTile(m)}
						{/each}
					</ul>
				{:else}
					<!-- Browse: date sections reserved from the layout counts; only the
					     units near the viewport render, the rest are padding + placeholders
					     that fill as they demand-load. -->
					{#each sections as section, i (section.key)}
						{const win = $derived(sectionWindows?.[i] ?? null)}
						{@render sectionHeader(section.label, section.key)}
						<ul
							class="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6"
							style={win ? `padding-top:${win.padTop}px;padding-bottom:${win.padBottom}px` : ''}
						>
							{#each unitIndices(section, i, win) as gi (gi)}
								{const unit = $derived(feed.unitAt(gi))}
								{#if !unit}
									{@render placeholderTile()}
								{:else if unit.groupKind === 'solo'}
									{@render unitTile(unit)}
								{:else}
									{@render unitCard(unit)}
								{/if}
							{/each}
						</ul>
					{/each}
				{/if}
			{/if}

			{#if loadError}
				<!-- Browse layout/units load failure (incl. a timed-out fetch or a
				     failed demand page). Retry re-runs the load, which reseeds the feed
				     and clears any failed-page markers so the range is fetched again. -->
				<div
					class="mt-4 flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm alert-danger"
				>
					<span>{loadError}</span>
					<button
						type="button"
						onclick={() => {
							loadError = null;
							void reloadFeed();
						}}
						class="shrink-0 rounded-md border border-border-strong bg-surface-panel px-3 py-1 text-xs transition hover:bg-surface-raised"
					>
						Retry
					</button>
				</div>
			{/if}

			{#if error}
				<!-- Delete / lightbox failure. Distinct from loadError (no Retry — there's
				     nothing for a generic reload to re-attempt); re-doing the action
				     clears it. -->
				<div class="mt-4 rounded-md border px-3 py-2 text-sm alert-danger">
					{error}
				</div>
			{/if}
		</div>
		{#if !drillUnit && months.length > 1}
			<GalleryTimelineRail
				class="absolute inset-y-0 right-0 z-20 w-7"
				periods={months}
				activeKey={activeSectionKey}
				onjump={jumpToMonth}
			/>
		{/if}
	</div>
</div>

<MediaLightbox
	media={lightbox}
	onClose={() => showLightbox(null)}
	onDelete={deleteOne}
	{deletingId}
	conversationsUsingThis={lightboxConversations}
	{conversationsError}
	siblings={lightboxSiblings}
	onNavigate={openLightboxById}
	onPrefetch={prefetchLightboxItem}
	peekFavorite={(id: string) => (localLightboxItem(id) ?? lightboxItems.peek(id))?.favorite}
	avatarTargets={data.customModels.map((c: CustomModelSummary) => ({
		kind: 'preset' as const,
		id: c.id,
		name: c.name,
		avatarMediaId: c.avatarMediaId,
	}))}
	onSetAvatar={setAvatar}
	{settingAvatar}
	onToggleFavorite={toggleFavorite}
	{favoritingId}
/>
