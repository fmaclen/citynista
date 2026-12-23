<script lang="ts">
	import { getEditorContext } from '$lib/editor.svelte';

	const editor = getEditorContext();
</script>

{#if editor.scenery}
	<a
		class="fixed right-3 bottom-3 z-40 rounded bg-black/40 px-2 py-1 text-xs text-white/80 hover:text-white focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none"
		href="https://www.openstreetmap.org/copyright"
		target="_blank"
		rel="noreferrer"
	>
		{editor.scenery.credit}
	</a>
{/if}
