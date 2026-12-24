<script lang="ts">
	import { X } from '@lucide/svelte';
	import type { Snippet } from 'svelte';
	import { Button } from '#lib/components/ui/button/index.ts';

	let {
		open,
		title,
		subtitle,
		wide = 496,
		onclose,
		children,
		footer
	}: {
		open: boolean;
		title: string;
		subtitle?: string;
		// How wide it opens, in pixels.
		wide?: number;
		onclose: () => void;
		children: Snippet;
		footer?: Snippet;
	} = $props();

	const bar = 'flex shrink-0 items-center bg-muted/25 px-4 py-2';
	const margin = 12;
	const minWidth = $derived(Math.min(420, wide));
	const minHeight = 176;
	const edges = {
		n: 'inset-x-3 top-0 h-1 cursor-ns-resize',
		s: 'inset-x-3 bottom-0 h-1 cursor-ns-resize',
		e: 'inset-y-3 right-0 w-1 cursor-ew-resize',
		w: 'inset-y-3 left-0 w-1 cursor-ew-resize',
		nw: 'top-0 left-0 size-3 cursor-nwse-resize',
		ne: 'top-0 right-0 size-3 cursor-nesw-resize',
		sw: 'bottom-0 left-0 size-3 cursor-nesw-resize',
		se: 'bottom-0 right-0 size-5 cursor-nwse-resize'
	};
	type Placement = { x?: number; y?: number; width?: number; height?: number };
	type Action = keyof typeof edges | 'move';
	let placement = $state<Placement>({});
	let frame = $state<HTMLElement>()!;
	let viewportWidth = $state(0);
	let viewportHeight = $state(0);
	let measuredHeight = $state(0);
	let gesture: {
		action: Action;
		pointer: number;
		x: number;
		y: number;
		box: DOMRect;
		before: Placement;
	} | null = null;

	// Until manually resized, follow the contents. Keep the title reachable
	// when selecting a taller road or shrinking the browser.
	const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(high, n));
	const width = $derived(Math.min(placement.width ?? wide, viewportWidth - 2 * margin));
	const left = $derived(
		clamp(placement.x ?? viewportWidth - width - 16, margin, viewportWidth - width - margin)
	);
	const top = $derived(clamp(placement.y ?? 16, margin, viewportHeight - measuredHeight - margin));

	function begin(event: PointerEvent, action: Action) {
		if (gesture || event.button !== 0 || !(event.currentTarget instanceof HTMLElement)) return;
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		gesture = {
			action,
			pointer: event.pointerId,
			x: event.clientX,
			y: event.clientY,
			box: frame.getBoundingClientRect(),
			before: placement
		};
	}

	function move(event: PointerEvent) {
		if (!gesture || event.pointerId !== gesture.pointer) return;
		const { box, action, before } = gesture;
		const dx = event.clientX - gesture.x;
		const dy = event.clientY - gesture.y;
		if (action === 'move') {
			placement = {
				...before,
				x: clamp(box.left + dx, margin, viewportWidth - box.width - margin),
				y: clamp(box.top + dy, margin, viewportHeight - box.height - margin)
			};
			return;
		}
		const next = { ...before, x: box.left, y: box.top };
		if (action.includes('w')) {
			next.x = clamp(box.left + dx, margin, box.right - minWidth);
			next.width = box.right - next.x;
		}
		if (action.includes('e'))
			next.width = clamp(box.width + dx, minWidth, viewportWidth - box.left - margin);
		if (action.includes('n')) {
			next.y = clamp(box.top + dy, margin, box.bottom - minHeight);
			next.height = box.bottom - next.y;
		}
		if (action.includes('s'))
			next.height = clamp(box.height + dy, minHeight, viewportHeight - box.top - margin);
		placement = next;
	}

	function cancel() {
		if (gesture) placement = gesture.before;
		gesture = null;
	}
	function escape(event: KeyboardEvent) {
		if (!gesture || event.key !== 'Escape') return;
		event.preventDefault();
		event.stopImmediatePropagation();
		cancel();
	}
</script>

<svelte:window
	bind:innerWidth={viewportWidth}
	bind:innerHeight={viewportHeight}
	onkeydowncapture={escape}
/>

{#if open}
	<aside
		bind:this={frame}
		bind:offsetHeight={measuredHeight}
		aria-label={title}
		class="fixed z-50 flex flex-col overflow-hidden rounded-xl border bg-background shadow-lg"
		style:left={left + 'px'}
		style:top={top + 'px'}
		style:width={width + 'px'}
		style:height={placement.height ? placement.height + 'px' : undefined}
		style:max-height={'calc(100dvh - ' + margin * 2 + 'px)'}
		onpointermove={move}
		onpointerup={(event) => {
			if (event.pointerId === gesture?.pointer) gesture = null;
		}}
		onpointercancel={cancel}
		onlostpointercapture={cancel}
	>
		<header class="{bar} border-b">
			<div
				class="-my-2 -ml-4 flex min-w-0 flex-1 cursor-grab touch-none items-center gap-2 self-stretch pl-4 select-none active:cursor-grabbing"
				role="presentation"
				title="Drag to move · Double-click to reset"
				onpointerdown={(event) => begin(event, 'move')}
				ondblclick={() => (placement = {})}
			>
				<h2 class="text-sm font-semibold">{title}</h2>
				{#if subtitle}<span class="truncate text-xs text-muted-foreground">{subtitle}</span>{/if}
			</div>
			<Button
				variant="ghost"
				size="icon-sm"
				class="text-muted-foreground hover:text-foreground"
				onclick={onclose}
				title="Close"
				aria-label="Close"
			>
				<X class="size-4" />
			</Button>
		</header>

		<div class="min-h-0 flex-1 overflow-auto overscroll-contain">
			{@render children()}
		</div>
		{#if footer}
			<footer class="{bar} justify-between border-t">
				{@render footer()}
			</footer>
		{/if}
		{#each Object.entries(edges) as [edge, css] (edge)}
			<div
				class="absolute z-30 touch-none {css}"
				role="presentation"
				data-resize={edge}
				onpointerdown={(event) => begin(event, edge as Action)}
			>
				{#if edge === 'se'}
					<svg
						aria-hidden="true"
						class="absolute right-1 bottom-1 size-3 text-muted-foreground/60"
						viewBox="0 0 12 12"
						stroke="currentColor"
						stroke-linecap="round"
						stroke-width="1.5"
					>
						<path d="M2 10 10 2 M7 10 10 7" />
					</svg>
				{/if}
			</div>
		{/each}
	</aside>
{/if}
