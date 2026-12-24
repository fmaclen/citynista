<script lang="ts">
	import { getEditorContext } from '#lib/editor.svelte.ts';

	const editor = getEditorContext();
</script>

<div
	class="pointer-events-none fixed bottom-3 left-3 z-50 rounded bg-black/40 px-2 py-1 font-mono text-xs text-white/80"
>
	{editor.fps ? `${editor.fps} FPS` : 'Idle'}
</div>
