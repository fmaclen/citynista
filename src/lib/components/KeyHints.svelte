<script lang="ts">
	import { getEditorContext } from '#lib/editor.svelte.ts';
	import { CHIP, NOTE } from './chip';

	const editor = getEditorContext();
	const mac = /Mac|iP(hone|ad)/.test(navigator.platform);
</script>

{#if editor.hints.length}
	<ul class="pointer-events-none flex flex-row gap-2" aria-label="Keys">
		{#each editor.hints as hint (hint.label)}
			<li class="flex items-center gap-1.5 {CHIP}">
				{#each hint.keys as key, i (key)}
					{#if i}<span class={NOTE}>or</span>{/if}
					<kbd class="rounded border bg-muted px-1 font-sans">
						{key === 'Mod' ? (mac ? '⌘' : 'Ctrl') : key}
					</kbd>
				{/each}
				<span class={hint.warning ? 'text-destructive' : NOTE}>{hint.label}</span>
			</li>
		{/each}
	</ul>
{/if}
