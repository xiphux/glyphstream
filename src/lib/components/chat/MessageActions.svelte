<!--
	Per-message action toolbar: sibling branch navigation (‹ N/M › +
	delete-branch), copy, edit + reuse-in-new-chat (user msgs), retry
	(assistant msgs), and a token-usage popover. Sits directly below a message
	bubble, aligned to the same side (right for user, left for assistant),
	hover-revealed wherever the device can hover (`can-hover:`, any width) and
	permanently visible where it can't — a touch device never fires the reveal.

	Purely presentational — every action is a callback the page wires to
	its copy/edit/reuse/retry/select-sibling/delete handlers.
-->
<script lang="ts">
	import { Popover } from 'bits-ui';
	import {
		Check,
		ChevronLeft,
		ChevronRight,
		Copy,
		Info,
		MessageSquarePlus,
		Pencil,
		RotateCcw,
		Trash2,
	} from '@lucide/svelte';
	import type { ChatMessage } from '#lib/types/api.js';

	interface Props {
		message: ChatMessage;
		/** The row whose siblings `‹ N/M ›` steps through and delete removes:
		 *  the head of a tool turn, whose action row sits under its last
		 *  assistant (see `turnHeads`). Defaults to `message`. */
		branchHead?: ChatMessage;
		generating: boolean;
		/** True while this message's copy confirmation checkmark is showing. */
		recentlyCopied: boolean;
		/** Whether the message has any copyable text (hides Copy when not). */
		canCopy: boolean;
		/** Tokens sent to the model at this user turn; only meaningful for
		 *  user messages, null otherwise. */
		userSentTokens: number | null;
		onCopy: () => void;
		onEdit: () => void;
		/** Start a new chat pre-filled with this prompt (never auto-submits). */
		onReuse: () => void;
		onRetry: () => void;
		onSelectSibling: (id: string, dir: 1 | -1) => void;
		onDeleteBranch: () => void;
	}

	let {
		message,
		branchHead = message,
		generating,
		recentlyCopied,
		canCopy,
		userSentTokens,
		onCopy,
		onEdit,
		onReuse,
		onRetry,
		onSelectSibling,
		onDeleteBranch,
	}: Props = $props();

	const tokenFmt = new Intl.NumberFormat();

	const isUser = $derived(message.role === 'user');
	const showEdit = $derived(message.role === 'user');
	const showReuse = $derived(message.role === 'user');
	const showRetry = $derived(message.role === 'assistant');
	const assistantOut = $derived(message.role === 'assistant' ? (message.tokensOut ?? 0) : 0);
	// Media (image/video) rows carry no token count — for them the popover
	// shows a raw generation time instead of a tok/s rate.
	const isMedia = $derived(
		message.role === 'assistant' &&
			message.parts.some((p) => p.type === 'image' || p.type === 'video'),
	);
	const genMs = $derived(message.role === 'assistant' ? message.genMs : null);
	// One decimal second, e.g. "3.1s". Sub-second still reads naturally ("0.4s").
	const genSeconds = $derived(genMs != null && genMs > 0 ? genMs / 1000 : null);
	// tok/s only when we have both a token count and a positive span.
	const tokPerSec = $derived(
		assistantOut > 0 && genMs != null && genMs > 0 ? assistantOut / (genMs / 1000) : null,
	);
	const rateFmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
	const secFmt = new Intl.NumberFormat(undefined, {
		minimumFractionDigits: 1,
		maximumFractionDigits: 1,
	});
	const showTokens = $derived(
		(message.role === 'assistant' && (assistantOut > 0 || genSeconds != null)) ||
			(message.role === 'user' && userSentTokens != null && userSentTokens > 0),
	);
	const siblingCount = $derived(branchHead.siblingCount ?? 1);
	const hasSiblings = $derived(siblingCount > 1);
	const pos = $derived(branchHead.siblingPosition ?? 1);
	const ids = $derived(branchHead.siblingIds ?? [branchHead.id]);
</script>

<div
	class="mt-1 flex items-center gap-1 opacity-100 transition-opacity can-hover:opacity-0 group-hover:opacity-100 {isUser
		? 'justify-end'
		: 'justify-start'}"
>
	<!--
		For user bubbles (justify-end), CSS `order` pulls the sibling group
		flush to the left edge so the "‹ N/M › 🗑" cluster reads as one
		coherent unit, with Info bumped between siblings and copy/edit (via
		-order-1 below). Assistant bubbles get no order tweaks and follow
		DOM order.
	-->
	{#if hasSiblings}
		<button
			type="button"
			onclick={() => onSelectSibling(ids[pos - 2], -1)}
			disabled={pos === 1 || generating}
			aria-label="Previous sibling"
			title="Previous"
			class={[
				'flex h-7 w-7 items-center justify-center rounded-md text-fg-muted transition hover:bg-surface-sunken hover:text-fg-secondary disabled:opacity-30 disabled:hover:bg-transparent',
				isUser && 'order-first',
			]}
		>
			<ChevronLeft size={14} strokeWidth={2.25} />
		</button>
		<span class={['text-xs tabular-nums text-fg-muted', isUser && 'order-first']}>
			{pos} / {siblingCount}
		</span>
		<button
			type="button"
			onclick={() => onSelectSibling(ids[pos], 1)}
			disabled={pos === siblingCount || generating}
			aria-label="Next sibling"
			title="Next"
			class={[
				'flex h-7 w-7 items-center justify-center rounded-md text-fg-muted transition hover:bg-surface-sunken hover:text-fg-secondary disabled:opacity-30 disabled:hover:bg-transparent',
				isUser && 'order-first',
			]}
		>
			<ChevronRight size={14} strokeWidth={2.25} />
		</button>
		<!-- Trash this branch. Only meaningful (and only shown) when siblings
			 exist — deleting an only-branch would just be truncating the
			 conversation, a different operation that isn't exposed here.
			 Server defensively re-checks. -->
		<button
			type="button"
			onclick={onDeleteBranch}
			disabled={generating}
			aria-label="Delete this branch"
			title="Delete branch"
			class={[
				'flex h-7 w-7 items-center justify-center rounded-md text-fg-muted transition hover:bg-danger/10 hover:text-danger disabled:opacity-30 disabled:hover:bg-transparent',
				isUser && 'order-first',
			]}
		>
			<Trash2 size={14} strokeWidth={2.25} />
		</button>
	{/if}
	{#if canCopy}
		<button
			type="button"
			onclick={onCopy}
			aria-label={recentlyCopied ? 'Copied' : 'Copy message'}
			title={recentlyCopied ? 'Copied' : 'Copy'}
			class="flex h-7 w-7 items-center justify-center rounded-md text-fg-muted transition hover:bg-surface-sunken hover:text-fg-secondary"
		>
			{#if recentlyCopied}
				<Check size={14} strokeWidth={2.25} class="text-success" />
			{:else}
				<Copy size={14} strokeWidth={2.25} />
			{/if}
		</button>
	{/if}
	{#if showEdit}
		<button
			type="button"
			onclick={onEdit}
			disabled={generating}
			aria-label="Edit message"
			title="Edit"
			class="flex h-7 w-7 items-center justify-center rounded-md text-fg-muted transition hover:bg-surface-sunken hover:text-fg-secondary disabled:opacity-30 disabled:hover:bg-transparent"
		>
			<Pencil size={14} strokeWidth={2.25} />
		</button>
	{/if}
	{#if showReuse}
		<button
			type="button"
			onclick={onReuse}
			disabled={generating}
			aria-label="New chat from this prompt"
			title="New chat from prompt"
			class="flex h-7 w-7 items-center justify-center rounded-md text-fg-muted transition hover:bg-surface-sunken hover:text-fg-secondary disabled:opacity-30 disabled:hover:bg-transparent"
		>
			<MessageSquarePlus size={14} strokeWidth={2.25} />
		</button>
	{/if}
	{#if showRetry}
		<button
			type="button"
			onclick={onRetry}
			disabled={generating}
			aria-label="Retry"
			title="Retry"
			class="flex h-7 w-7 items-center justify-center rounded-md text-fg-muted transition hover:bg-surface-sunken hover:text-fg-secondary disabled:opacity-30 disabled:hover:bg-transparent"
		>
			<RotateCcw size={14} strokeWidth={2.25} />
		</button>
	{/if}
	{#if showTokens}
		<Popover.Root>
			<!--
				Action buttons are ordered most→least important from the bubble
				outward — Info, the "least likely" button, sits farthest from
				the bubble. For assistant bubbles (justify-start) that's the
				rightmost slot, which Info gets naturally via DOM order. For
				user bubbles (justify-end), the rightmost slot is *closest* to
				the bubble; `-order-1` flips Info ahead of copy/edit. The
				sibling group above takes `order-first` (-9999) so the chevrons
				stay glued together to the far left, with Info slotting in
				between siblings and the copy/edit cluster.
			-->
			<Popover.Trigger
				aria-label="Token usage for this message"
				title="Token usage"
				class="flex h-7 w-7 items-center justify-center rounded-md border-0 bg-transparent text-fg-muted transition hover:bg-surface-sunken hover:text-fg-secondary data-[state=open]:bg-surface-sunken data-[state=open]:text-fg-secondary {isUser
					? '-order-1'
					: ''}"
			>
				<Info size={14} strokeWidth={2.25} />
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					sideOffset={4}
					class="z-overlay max-w-[260px] rounded-md border border-border surface-glass gs-pop px-3 py-2 text-xs shadow-lg"
				>
					{#if message.role === 'user'}
						<dl class="grid grid-cols-[auto_auto] gap-x-4 gap-y-1 tabular-nums">
							<dt class="text-fg-muted">Sent to model</dt>
							<dd class="text-right font-medium text-fg">
								{tokenFmt.format(userSentTokens ?? 0)}
							</dd>
						</dl>
						<p class="mt-2 text-[11px] leading-snug text-fg-muted">
							Full conversation passed to the model at this turn — includes the system prompt and
							prior messages, not just this one.
						</p>
					{:else if isMedia}
						<dl class="grid grid-cols-[auto_auto] gap-x-4 gap-y-1 tabular-nums">
							<dt class="text-fg-muted">Generated in</dt>
							<dd class="text-right font-medium text-fg">
								{genSeconds != null ? `${secFmt.format(genSeconds)}s` : '—'}
							</dd>
						</dl>
					{:else}
						<dl class="grid grid-cols-[auto_auto] gap-x-4 gap-y-1 tabular-nums">
							<dt class="text-fg-muted">Generated</dt>
							<dd class="text-right font-medium text-fg">
								{tokenFmt.format(assistantOut)}
							</dd>
							{#if tokPerSec != null && genSeconds != null}
								<dt class="text-fg-muted">Speed</dt>
								<dd class="text-right font-medium text-fg">
									{rateFmt.format(tokPerSec)} tok/s · {secFmt.format(genSeconds)}s
								</dd>
							{/if}
						</dl>
					{/if}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	{/if}
</div>
