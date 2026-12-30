<script lang="ts">
	import { bucketLabel, monthStartMs } from '#lib/gallery-date-buckets.js';

	interface Period {
		key: string; // 'YYYY-MM', newest-first
		count: number;
	}

	let {
		periods,
		activeKey = null,
		onjump,
		class: className = '',
	}: {
		periods: Period[];
		activeKey?: string | null;
		onjump: (key: string) => void;
		class?: string;
	} = $props();

	let railEl = $state<HTMLElement | null>(null);
	// Plain `let`, not $state — only ever read inside the pointer handlers
	// below, never from the template or a derivation.
	let pressing = false;
	let dragMoved = $state(false);
	let startY = 0;
	let bubbleKey = $state<string | null>(null);
	let bubbleY = $state(0);
	const DRAG_THRESHOLD = 4; // px before a press becomes a scrub

	const monthLabel = (key: string) => bucketLabel(monthStartMs(key), 'month');
	const yearOf = (key: string) => key.slice(0, 4);

	// Index of the period nearest a clientY within the rail (ticks are evenly
	// distributed top→bottom, so tick i sits at i/(n-1)).
	function indexAt(clientY: number): number {
		if (!railEl || periods.length === 0) return 0;
		const r = railEl.getBoundingClientRect();
		const frac = r.height > 0 ? (clientY - r.top) / r.height : 0;
		const i = Math.round(frac * (periods.length - 1));
		return Math.min(periods.length - 1, Math.max(0, i));
	}

	function updateBubble(clientY: number) {
		if (!railEl) return;
		const i = indexAt(clientY);
		bubbleKey = periods[i]?.key ?? null;
		bubbleY = clientY - railEl.getBoundingClientRect().top;
	}

	// Press does NOT capture the pointer — capturing on pointerdown retargets the
	// synthesized `click` to this container, so the tick <button>'s onclick (the
	// tap + keyboard path) would never fire. We only capture once a real scrub
	// starts (past a small threshold), so taps click normally and drags still get
	// robust pointer tracking.
	function onPointerDown(e: PointerEvent) {
		pressing = true;
		dragMoved = false;
		startY = e.clientY;
	}

	function onPointerMove(e: PointerEvent) {
		if (!pressing) return;
		if (!dragMoved && Math.abs(e.clientY - startY) > DRAG_THRESHOLD) {
			dragMoved = true;
			railEl?.setPointerCapture(e.pointerId);
		}
		if (dragMoved) updateBubble(e.clientY);
	}

	function onPointerUp(e: PointerEvent) {
		if (!pressing) return;
		pressing = false;
		if (dragMoved) {
			if (railEl?.hasPointerCapture(e.pointerId)) railEl.releasePointerCapture(e.pointerId);
			const key = periods[indexAt(e.clientY)]?.key;
			if (key) onjump(key);
			// Leave dragMoved=true so the synthetic click that follows a drag is
			// swallowed by the tick handler below, which resets it.
		}
		bubbleKey = null;
	}

	// Discrete activation (mouse click without a drag, plus keyboard Enter/Space
	// on a focused tick). A drag's trailing click is suppressed via dragMoved.
	function onTickClick(key: string) {
		if (dragMoved) {
			dragMoved = false;
			return;
		}
		onjump(key);
	}
</script>

{#if periods.length > 0}
	<div
		bind:this={railEl}
		class="flex touch-none flex-col justify-between py-2 select-none {className}"
		onpointerdown={onPointerDown}
		onpointermove={onPointerMove}
		onpointerup={onPointerUp}
		onpointercancel={onPointerUp}
		role="presentation"
	>
		{#each periods as p, i (p.key)}
			{const yearBoundary = $derived(i === 0 || yearOf(p.key) !== yearOf(periods[i - 1].key))}
			<button
				type="button"
				onclick={() => onTickClick(p.key)}
				aria-label="Jump to {monthLabel(p.key)}"
				aria-current={p.key === activeKey ? 'true' : undefined}
				class="group flex items-center justify-end gap-1 outline-none"
			>
				{#if yearBoundary}
					<span class="text-[9px] leading-none text-fg-muted tabular-nums">{yearOf(p.key)}</span>
				{/if}
				<span
					class="block rounded-full transition-all group-hover:bg-fg-default group-focus-visible:bg-fg-default {p.key ===
					activeKey
						? 'h-1 w-3 bg-fg-default'
						: 'h-px bg-border-strong'} {yearBoundary ? 'w-3' : 'w-2'}"
				></span>
			</button>
		{/each}
	</div>

	{#if dragMoved && bubbleKey}
		<div
			class="pointer-events-none absolute right-8 z-20 -translate-y-1/2 rounded-md bg-surface-inverse px-2 py-1 text-xs whitespace-nowrap text-fg-inverse shadow-lg"
			style="top: {bubbleY}px"
		>
			{monthLabel(bubbleKey)}
		</div>
	{/if}
{/if}
