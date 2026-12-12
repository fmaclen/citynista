<script lang="ts">
	import { getEditorContext } from '$lib/editor.svelte';
	import type { Measure } from '$lib/core/measure';
	import { CHIP, NOTE } from './chip';

	// The numbers of what is being drawn or reshaped (core/measure.ts), each
	// on the map where the thing it measures is, following it and the camera.
	const editor = getEditorContext();

	const text = (m: Measure) =>
		m.kind === 'offset'
			? `${Number(m.value.toFixed(3))} m`
			: m.kind === 'angle'
				? `${m.value}°`
				: `${m.value.toFixed(1)} m${m.kind === 'radius' ? ' radius' : ''}`;

	let placed = $state.raw<{ x: number; y: number }[]>([]);

	// Placed afresh each frame while there are any, so they hold their place
	// as the camera moves.
	$effect(() => {
		const readout = editor.readout;
		const scene = editor.sceneManager;
		if (!scene || readout.length === 0) {
			placed = [];
			return;
		}
		let raf = 0;
		const update = () => {
			raf = requestAnimationFrame(update);
			placed = readout.map((m) => scene.worldToScreen(m.x, m.y));
		};
		update();
		return () => cancelAnimationFrame(raf);
	});
</script>

{#each editor.readout as measure, i (i)}
	{@const at = placed[i]}
	{#if at}
		<div
			class="pointer-events-none fixed z-30 -translate-x-1/2 -translate-y-1/2 tabular-nums {CHIP}"
			style="left:{at.x}px;top:{at.y - (measure.kind === 'offset' ? 36 : 0)}px"
			data-testid="readout"
		>
			<span class={NOTE}>{text(measure)}</span>
		</div>
	{/if}
{/each}
