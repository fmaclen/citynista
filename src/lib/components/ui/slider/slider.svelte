<script lang="ts">
	import { Slider as SliderPrimitive } from 'bits-ui';

	let {
		label,
		value,
		min,
		max,
		step = 1,
		onchange,
		oncommit
	}: {
		label: string;
		value: number;
		min: number;
		max: number;
		step?: number;
		onchange: (value: number) => void;
		oncommit: () => void;
	} = $props();

	let pressed = false;

	// Like a clicked button, a dragged thumb hands the keyboard back to the page.
	function commit() {
		oncommit();
		if (pressed && document.activeElement instanceof HTMLElement) document.activeElement.blur();
		pressed = false;
	}
</script>

<SliderPrimitive.Root
	type="single"
	{value}
	{min}
	{max}
	{step}
	onValueChange={onchange}
	onValueCommit={commit}
	onpointerdown={() => (pressed = true)}
	class="relative flex h-8 w-full touch-none items-center select-none"
>
	<span class="relative h-1 w-full overflow-hidden rounded-full bg-input">
		<SliderPrimitive.Range class="absolute h-full bg-primary" />
	</span>
	<SliderPrimitive.Thumb
		index={0}
		aria-label={label}
		class="block size-4 rounded-full border border-primary bg-background shadow-sm ring-ring/50 transition-shadow outline-none hover:ring-4 focus-visible:ring-4"
	/>
</SliderPrimitive.Root>
