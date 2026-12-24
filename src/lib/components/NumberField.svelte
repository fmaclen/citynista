<script lang="ts">
	import { tick, type Snippet } from 'svelte';

	let {
		label,
		unit,
		value,
		min,
		max,
		name,
		placeholder,
		disabled = false,
		onset,
		children
	}: {
		label: string;
		unit: string;
		value: number | null;
		min?: number;
		max?: number;
		name?: string;
		placeholder?: string;
		disabled?: boolean;
		onset?: (value: number) => void;
		children?: Snippet;
	} = $props();

	const shown = $derived(value === null ? '' : String(Number(value.toFixed(1))));

	async function set(input: HTMLInputElement) {
		if (!onset) return;
		if (input.value && input.checkValidity()) onset(input.valueAsNumber);
		// Whatever was typed, show what it came to.
		await tick();
		input.value = shown;
	}
</script>

<label
	class="flex h-8 min-w-0 items-center gap-1.5 rounded-md border border-input bg-background px-2 text-xs text-muted-foreground shadow-xs transition-[color,box-shadow] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50 has-disabled:opacity-50"
	title={label}
>
	{@render children?.()}
	<input
		type="number"
		step="any"
		aria-label={label}
		class="w-full min-w-0 [appearance:textfield] bg-transparent text-right text-sm text-foreground tabular-nums outline-none [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
		value={shown}
		required
		{min}
		{max}
		{name}
		{placeholder}
		{disabled}
		onfocus={(e) => e.currentTarget.select()}
		onchange={(e) => set(e.currentTarget)}
		onkeydown={(e) => {
			const input = e.currentTarget;
			if (e.key === 'Escape') input.value = shown;
			// Enter in a form sends the form.
			if (e.key === 'Escape' || (e.key === 'Enter' && !input.form)) input.blur();
		}}
	/>
	{unit}
</label>
