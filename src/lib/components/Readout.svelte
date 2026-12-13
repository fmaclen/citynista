<script lang="ts">
	import { getEditorContext } from '$lib/editor.svelte';
	import type { Measure } from '$lib/core/measure';
	import { CHIP, NOTE } from './chip';

	const editor = getEditorContext();

	const text = (m: Measure) =>
		m.kind === 'offset'
			? `${Number(m.value.toFixed(3))} m`
			: m.kind === 'angle'
				? `${m.value}°`
				: `${m.value.toFixed(1)} m${m.kind === 'radius' ? ' radius' : ''}`;
</script>

{#each editor.readout as measure, i (i)}
	{@const at = editor.sceneManager.worldToScreen(measure.x, measure.y)}
	<div
		class="pointer-events-none fixed z-30 -translate-x-1/2 -translate-y-1/2 tabular-nums {CHIP}"
		style="left:{at.x}px;top:{at.y - (measure.kind === 'offset' ? 36 : 0)}px"
		data-testid="readout"
	>
		<span class={NOTE}>{text(measure)}</span>
	</div>
{/each}
