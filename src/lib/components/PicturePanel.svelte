<script lang="ts">
	import { getEditorContext } from '#lib/editor.svelte.ts';
	import { heightOf, resize, turn } from '#lib/core/pictures.ts';
	import type { PictureData } from '#lib/core/types.ts';
	import { editPictures, setLength } from '#lib/pictures.ts';
	import { press } from '#lib/utils.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Slider } from '#lib/components/ui/slider/index.ts';
	import { Lock, LockOpen, RotateCw, Ruler, Trash2 } from '@lucide/svelte';
	import EditorWindow from './EditorWindow.svelte';
	import NumberField from './NumberField.svelte';

	const editor = getEditorContext();
	const picked = $derived(editor.pickedPictures);
	const only = $derived(picked.length === 1 ? picked[0] : null);
	const opacity = $derived(Math.round((picked[0]?.opacity ?? 1) * 100));
	const over = $derived(picked.length > 0 && picked.every((p) => p.over));
	const marked = $derived.by(() => {
		const [a, b] = editor.measuring ?? [];
		return a && b ? Math.hypot(b.x - a.x, b.y - a.y) : null;
	});

	const ready = $derived(marked !== null);

	const locked = $derived(picked.length > 0 && picked.every((p) => p.locked));
	const lock = (on: boolean) => edit((p) => (p.locked = on || undefined));

	const ICONS = [
		{
			label: 'Lock',
			title: 'Lock in place, so clicks and drags go through it',
			icon: Lock,
			act: () => lock(true)
		},
		{ label: 'Delete', title: 'Delete', icon: Trash2, act: () => editor.deleteSelected() }
	];

	const edit = (change: (p: PictureData) => void) => editPictures(editor, change);

	const LAYERS = [
		{ label: 'Under roads', above: false },
		{ label: 'Over roads', above: true }
	];

	function lay(above: boolean) {
		if (above === over) return;
		edit((p) => {
			p.over = above;
			// Let the roads show through.
			if (above) p.opacity = Math.min(p.opacity, 0.5);
		});
	}

	function scale(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
		event.preventDefault();
		setLength(editor, Number(new FormData(event.currentTarget).get('length')));
	}

	// The keyboard goes to the length as soon as there is something to measure.
	$effect(() => {
		if (ready)
			document
				.querySelector<HTMLInputElement>('#picture-scale input')
				?.focus({ preventScroll: true });
	});
</script>

<EditorWindow
	open={picked.length > 0}
	title={only ? 'Picture' : `${picked.length} pictures`}
	wide={360}
	onclose={() => editor.clearSelection()}
	footer={editor.measuring ? measuring : actions}
>
	{#if editor.measuring}
		<form id="picture-scale" class="flex min-h-38 flex-col gap-3 p-4 text-sm" onsubmit={scale}>
			<p>Mark both ends of something in the picture.</p>
			<div class="grid grid-cols-3 items-center gap-2">
				<span class="text-muted-foreground">Real length</span>
				<NumberField
					label="Real length"
					unit="m"
					name="length"
					min={0.1}
					value={null}
					placeholder={marked?.toFixed(2)}
					disabled={!ready}
				/>
			</div>
			<p class="mt-auto text-xs text-muted-foreground">
				A traffic lane works well. Most are 3.5 m wide, on a small street often 3 m.
			</p>
		</form>
	{:else}
		<div class="grid grid-cols-3 items-center gap-x-2 gap-y-3 p-4 text-sm">
			{#if only}
				<NumberField
					label="Width"
					disabled={locked}
					unit="m"
					min={1}
					value={only.width}
					onset={(width) => edit((p) => resize(p, width, p))}
				>
					W
				</NumberField>
				<NumberField
					label="Height"
					disabled={locked}
					unit="m"
					min={1}
					value={heightOf(only)}
					onset={(height) => edit((p) => resize(p, height * p.aspect, p))}
				>
					H
				</NumberField>
				<NumberField
					label="Rotation"
					disabled={locked}
					unit="°"
					value={only.angle ?? 0}
					onset={(degrees) => edit((p) => turn(p, degrees))}
				>
					<RotateCw class="size-3.5 shrink-0" />
				</NumberField>
			{/if}
			<span class="text-muted-foreground">Opacity</span>
			<Slider
				label="Opacity"
				min={10}
				max={100}
				value={opacity}
				onchange={(percent) => editPictures(editor, (p) => (p.opacity = percent / 100), true)}
				oncommit={() => editor.savePictures()}
			/>
			<NumberField
				label="Opacity"
				unit="%"
				min={10}
				max={100}
				value={opacity}
				onset={(percent) => edit((p) => (p.opacity = percent / 100))}
			/>
			<span class="text-muted-foreground">Layer</span>
			<div
				class="col-span-2 grid grid-cols-2 gap-0.5 rounded-lg bg-muted p-0.5"
				role="group"
				aria-label="Layer"
			>
				{#each LAYERS as { label, above } (label)}
					<button
						class="h-7 rounded-md text-xs font-medium transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 {over ===
						above
							? 'bg-background shadow-xs'
							: 'text-muted-foreground hover:text-foreground'}"
						aria-pressed={over === above}
						onclick={press(() => lay(above))}
					>
						{label}
					</button>
				{/each}
			</div>
		</div>
	{/if}
</EditorWindow>

{#snippet actions()}
	{#if locked}
		<Button variant="outline" size="sm" onclick={press(() => lock(false))}>
			<LockOpen />Unlock
		</Button>
	{:else}
		{#if only}
			<Button variant="outline" size="sm" onclick={press(() => editor.startMeasuring())}>
				<Ruler />Set scale…
			</Button>
		{/if}
		<div class="ml-auto flex gap-1">
			{#each ICONS as { label, title, icon: Icon, act } (label)}
				<Button
					variant="ghost"
					size="icon-sm"
					class="text-muted-foreground hover:text-foreground"
					onclick={press(act)}
					{title}
					aria-label={label}
				>
					<Icon />
				</Button>
			{/each}
		</div>
	{/if}
{/snippet}

{#snippet measuring()}
	<Button variant="outline" size="sm" onclick={press(() => editor.stopMeasuring())}>Cancel</Button>
	<Button type="submit" form="picture-scale" size="sm" disabled={!ready}>Set scale</Button>
{/snippet}
