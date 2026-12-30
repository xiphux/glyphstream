<!--
	Shared body renderer for chat bubbles. Both the persisted message
	view (MessageBubble) and the live streaming view (InFlightBubble)
	convert their state into the same RenderBlock[] shape (see
	chat-render.ts) and draw them here — one place for the structural
	rendering of reasoning / text / tool calls / media so the
	live-streaming view and the canonical post-reload view never drift.
	Add a new content type once here, get it in both.
-->
<script lang="ts">
	import { CircleAlert } from '@lucide/svelte';
	import ToolCallBlock from '#lib/components/ToolCallBlock.svelte';
	import CanvasCard from '#lib/components/chat/CanvasCard.svelte';
	import FileAttachmentChip from '#lib/components/FileAttachmentChip.svelte';
	import { isCanvasTool, splitCanvasCards, type RenderBlock } from '#lib/chat-render.js';
	import { cssAspectRatio } from '#lib/aspect-ratio.js';
	import type { ApprovalAction } from '#lib/approval-workflow.js';
	import { codeCopyClicks, withCodeCopyButtons } from '#lib/code-copy.js';

	interface Props {
		blocks: RenderBlock[];
		/** Invoked when an image block is clicked (opens the lightbox). */
		onImageClick: (mediaId: string) => void;
		/** Media id currently being fetched for the lightbox; its image
		 *  button is disabled to avoid a double-open race. */
		openingLightboxFor?: string | null;
		/** Per-tool decisions the user has staged. Pending tool blocks
		 *  read their own toolCallId out of this map to highlight the
		 *  selected button. */
		approvalDecisions?: Map<string, ApprovalAction>;
		approvalBusy?: boolean;
		onApprovalSelect?: (toolCallId: string, action: ApprovalAction) => void;
		/** Copy buttons on code blocks. Off while the text is still streaming:
		 *  the growing element is re-created every frame, so a button in it is
		 *  replaced mid-click and the click lands on nothing. */
		codeCopy?: boolean;
	}

	let {
		blocks,
		onImageClick,
		openingLightboxFor = null,
		approvalDecisions,
		approvalBusy = false,
		onApprovalSelect,
		codeCopy = true,
	}: Props = $props();

	// Successful canvas edits don't render inline — the chat page hoists them to
	// one card at the bottom of the whole assistant group (see splitCanvasCards).
	// A failed edit stays inline here as a small note where it happened.
	let split = $derived(splitCanvasCards(blocks));

	function blockKey(b: RenderBlock, i: number): string {
		if (b.type === 'tool_call') return 'tool_call:' + b.toolCallId;
		if (b.type === 'image' || b.type === 'video' || b.type === 'file') {
			return b.type + ':' + b.mediaId;
		}
		return b.type + ':' + i;
	}
</script>

{#each split.body as block, i (blockKey(block, i))}
	{#if block.type === 'reasoning'}
		<details
			open={block.open}
			class="mt-1 rounded-md border border-border-strong bg-surface-panel p-2 text-xs"
		>
			<summary class="cursor-pointer text-fg-muted">Reasoning</summary>
			<div class="mt-2 whitespace-pre-wrap break-words text-fg-secondary">
				{block.text}
			</div>
		</details>
	{:else if block.type === 'html'}
		<!-- HTML is either server-rendered (shiki, persisted assistant)
		     or client-rendered via renderLiveMarkdown (in-flight).
		     Both pass through markdown-it with html=false; safe to {@html}.
		     withCodeCopyButtons adds only markup of its own.
		     A live render comes in parts so that a finished element, whose
		     string is unchanged, is not rebuilt every frame; they share one
		     wrapper because a RenderBlock per part would space them apart. -->
		<div class="gs-prose mt-1" {@attach codeCopy && codeCopyClicks}>
			{#if block.parts}
				{#each block.parts as part, p (p)}
					<!-- biome-ignore lint/nursery/noSvelteAtHtmlTags: rendered markdown (markdown-it html=false) -->
					{@html codeCopy ? withCodeCopyButtons(part) : part}
				{/each}
			{:else}
				<!-- biome-ignore lint/nursery/noSvelteAtHtmlTags: rendered markdown (markdown-it html=false) -->
				{@html codeCopy ? withCodeCopyButtons(block.html) : block.html}
			{/if}
		</div>
	{:else if block.type === 'plain-text'}
		<div class="mt-1 whitespace-pre-wrap break-words">{block.text}</div>
	{:else if block.type === 'tool_call' && isCanvasTool(block.toolName)}
		<!-- Only failed canvas edits reach here (splitCanvasCards keeps them in the
		     body); a success is hoisted to the group-bottom card by the page.
		     CanvasCard renders the "didn't apply" note for a failure. -->
		<CanvasCard result={block.result} />
	{:else if block.type === 'tool_call'}
		<ToolCallBlock
			toolName={block.toolName}
			argumentsJson={block.arguments}
			argumentsHtml={block.argsHtml}
			result={block.result}
			isError={block.isError}
			status={block.status}
			attachments={block.attachments}
			toolCallId={block.toolCallId}
			decision={approvalDecisions?.get(block.toolCallId) ?? null}
			{approvalBusy}
			{onApprovalSelect}
		/>
	{:else if block.type === 'image'}
		{const mediaId = $derived(block.mediaId)}
		<button
			type="button"
			onclick={() => onImageClick(mediaId)}
			aria-label="Open image"
			class="mt-2 block w-full overflow-hidden rounded-lg p-0 text-left transition disabled:opacity-60"
			disabled={openingLightboxFor === mediaId}
		>
			<!-- The stored size reserves the box before the image loads, so the
			     thread doesn't jump; without one it sizes from the pixels. -->
			<!-- The default display copy. The lightbox chooses its own from a srcset
			     over the sizes, which on a phone is usually this same file. -->
			<img
				src="/api/media/{block.mediaId}/display"
				alt={block.alt ?? 'Image'}
				loading="lazy"
				style:aspect-ratio={cssAspectRatio(block)}
				class="block h-auto w-full max-h-[80vh] rounded-lg object-contain"
			/>
		</button>
	{:else if block.type === 'video'}
		<!-- svelte-ignore a11y_media_has_caption -->
		<video
			src="/api/media/{block.mediaId}/content"
			poster="/api/media/{block.mediaId}/thumbnail"
			preload="none"
			controls
			playsinline
			class="mt-2 block h-auto w-full max-h-[80vh] rounded-lg"
		></video>
	{:else if block.type === 'file'}
		<div class="mt-2">
			<FileAttachmentChip
				filename={block.filename}
				byteSize={block.byteSize}
				href={`/api/media/${block.mediaId}/content`}
			/>
		</div>
	{:else if block.type === 'error'}
		<p class="mt-1 flex items-start gap-1.5 text-sm text-danger">
			<CircleAlert size={15} class="mt-0.5 shrink-0" />
			<span class="break-words">{block.message}</span>
		</p>
	{/if}
{/each}
