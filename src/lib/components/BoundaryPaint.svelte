<script lang="ts">
	import { MATERIAL_COLOR } from '$lib/core/lane-types';
	import { Select as Primitive } from 'bits-ui';
	import * as Select from '$lib/components/ui/select';
	import { getEditorContext } from '$lib/editor.svelte';
	import { setBoundaryPaint } from '$lib/core/lane-template';
	import type { LanePaint } from '$lib/core/types';

	type Mark = { colour: 'white' | 'yellow'; dashed: boolean };
	let {
		index,
		marks,
		automatic,
		value,
		offset,
		menuClosed
	}: {
		index: number;
		marks: Mark[];
		automatic: Mark[];
		value?: LanePaint;
		offset: number;
		menuClosed: (open: boolean) => void;
	} = $props();
	const editor = getEditorContext();

	const choices = [
		{ value: 'auto', label: 'Auto' },
		{ value: 'none', label: 'None' },
		{ value: 'dashed', label: 'Dashed' },
		{ value: 'solid', label: 'Solid' },
		{ value: 'double', label: 'Double' }
	] as const;
	function choose(v: string) {
		const choice = choices.find((c) => c.value === v);
		if (choice)
			editor.editLanes((lanes) =>
				setBoundaryPaint(lanes, index, choice.value === 'auto' ? undefined : choice.value)
			);
	}
	const style = (paint: LanePaint | 'auto', lines: Mark[]) =>
		paint !== 'auto'
			? paint
			: lines.length > 1
				? 'double'
				: lines[0]?.dashed
					? 'dashed'
					: lines.length
						? 'solid'
						: 'none';
	const current = $derived(style(value ?? 'auto', marks));
	const colour = $derived((marks[0] ?? automatic[0])?.colour === 'yellow' ? '#ffda52' : 'white');
</script>

{#snippet stripe(paint: LanePaint)}
	{#if paint !== 'none'}
		<svg
			aria-hidden="true"
			viewBox="0 0 72 8"
			preserveAspectRatio="none"
			class="size-full max-h-2"
			stroke={colour}
			stroke-width="1.65"
		>
			{#if paint === 'double'}
				<path d="M0 2H72 M0 6H72" />
			{:else}
				<path d="M0 4H72" stroke-dasharray={paint === 'dashed' ? '10 6' : undefined} />
			{/if}
		</svg>
	{/if}
{/snippet}

<Select.Root
	type="single"
	onOpenChange={(open) => editor.highlightEdge(open ? index : null)}
	value={value ?? 'auto'}
	onValueChange={choose}
	onOpenChangeComplete={menuClosed}
>
	<Primitive.Trigger
		class="absolute inset-x-0 z-10 flex h-4 -translate-y-1/2 cursor-pointer items-center justify-center rounded-sm outline-none hover:bg-black/45 focus-visible:ring-2 focus-visible:ring-white data-[state=open]:bg-black/45"
		style={`top:calc(${index === 0 ? '0%' : '100%'} + ${offset}px)`}
		aria-label={current === 'none' ? 'Add marking' : `Edit ${current} marking`}
		title="Change marking"
		data-paint={current}
		onmouseenter={() => editor.highlightEdge(index)}
		onmouseleave={() => editor.highlightEdge(null)}
	>
		{@render stripe(current)}
	</Primitive.Trigger>
	<Select.Content side="right" align="center" sideOffset={8} class="min-w-40">
		{#each choices as choice (choice.value)}
			<Select.Item value={choice.value} label={choice.label}>
				<span
					class="flex h-5 w-14 items-center justify-center overflow-hidden rounded-sm"
					style:background-color={MATERIAL_COLOR.asphalt}
				>
					{@render stripe(style(choice.value, automatic))}
				</span>
				{choice.label}
			</Select.Item>
		{/each}
	</Select.Content>
</Select.Root>
