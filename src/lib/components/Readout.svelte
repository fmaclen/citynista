<script lang="ts">
	import { getEditorContext } from '#lib/editor.svelte.ts';
	import type { Measure } from '#lib/core/measure.ts';
	import { nodePoint, roadAt } from '#lib/core/road-line.ts';
	import { HOVER_COLOR, SELECT_COLOR } from '#lib/rendering/editor-palette.ts';
	import { CHIP, NOTE } from './chip';

	const editor = getEditorContext();

	function text(m: Measure) {
		if (m.kind === 'offset') return `${Number(m.value.toFixed(3))} m`;
		if (m.kind === 'ruler') return `${m.value.toFixed(2)} m`;
		if (m.kind === 'angle') return `${m.value}°`;
		const length = `${m.value.toFixed(1)} m`;
		if (m.kind === 'radius') return length + ' radius';
		if (m.grade === undefined) return length;
		return `${length} · ${m.grade > 0 ? '+' : ''}${m.grade.toFixed(1)}%`;
	}

	const measurements = $derived(
		editor.readout.map((m) => {
			const at = editor.sceneManager.worldToScreen(m.x, m.y, m.height);
			return {
				x: at.x,
				y: at.y - (m.kind === 'offset' || m.kind === 'ruler' ? 36 : 0),
				label: text(m)
			};
		})
	);

	const elevations = $derived.by(() => {
		const cursor = editor.elevationCursor;
		if (cursor)
			return cursor.height || cursor.explicit || editor.readout.some((m) => m.grade)
				? [cursor]
				: [];
		const nodes = editor.elevationNodes;
		if (editor.selectedSegments.size === 1 && !editor.selectedNodes.size) {
			const road = editor.graph.segments.get([...editor.selectedSegments][0]);
			if (!road) return [];
			const a = editor.heightOf(road.startNodeId),
				b = editor.heightOf(road.endNodeId);
			if (!a && !b) return [];
			const at = (t: number, height: number) => ({
				...roadAt(editor.graph, road, t)!.point,
				height
			});
			return a === b ? [at(0.5, a)] : [at(0, a), at(1, b)];
		}
		if (!nodes.length) return [];
		// For a group, show the two extremes instead of labelling every junction.
		let low = nodes[0],
			high = nodes[0];
		for (const node of nodes) {
			if (node.height < low.height) low = node;
			if (node.height > high.height) high = node;
		}
		if (!high.height) return [];
		return (low === high ? [high] : [low, high]).map((node) => ({
			...nodePoint(editor.graph, node),
			height: node.height
		}));
	});

	const guides = $derived.by(() => {
		if (!elevations.length) return [];
		const panel = document.querySelector('aside')?.getBoundingClientRect();
		const taken = measurements.map((m) => ({ x: m.x, y: m.y, radius: 12 + 3.6 * m.label.length }));
		const points = elevations.map(({ x, y, height }) => ({
			top: editor.sceneManager.worldToScreen(x, y, height),
			base: editor.sceneManager.worldToScreen(x, y),
			height
		}));
		for (const { top } of points) taken.push({ ...top, radius: 20 });
		return points.map(({ top, base, height }) => {
			// In plan view the two ends of the vertical coincide. Keep the label
			// clear of the ring, the other endpoint and the road's measurements.
			const offsets = [
				[0, -42],
				[48, -32],
				[-48, -32],
				[48, 32],
				[-48, 32],
				[0, 46]
			];
			const [dx, dy] =
				offsets.find(([dx, dy]) => {
					const x = top.x + dx,
						y = top.y + dy;
					if (x < 32 || x > innerWidth - 32 || y < 20 || y > innerHeight - 20) return false;
					if (
						panel &&
						x > panel.left - 32 &&
						x < panel.right + 32 &&
						y > panel.top - 18 &&
						y < panel.bottom + 18
					)
						return false;
					return !taken.some((p) => Math.abs(x - p.x) < p.radius + 30 && Math.abs(y - p.y) < 31);
				}) ?? offsets[0];
			const label = { x: top.x + dx, y: top.y + dy, radius: 28 };
			taken.push(label);
			return { top, base, label, height };
		});
	});
</script>

{#if guides.length}
	{const colour = $derived(
		'#' + (editor.elevationCursor ? HOVER_COLOR : SELECT_COLOR).toString(16)
	)}
	<svg class="pointer-events-none fixed inset-0 z-30 size-full" aria-hidden="true">
		{#each guides as { top, base, label }, i (i)}
			{const dot = $derived(editor.elevationCursor ? top : base)}
			<g stroke-linecap="round" stroke-linejoin="round">
				<path
					d="M{base.x} {base.y} L{top.x} {top.y} L{label.x} {label.y}"
					stroke="#111827"
					stroke-opacity=".65"
					stroke-width="3.5"
					fill="none"
				/>
				<line
					x1={base.x}
					y1={base.y}
					x2={top.x}
					y2={top.y}
					stroke={colour}
					stroke-dasharray="4 4"
					stroke-width="2"
				/>
				<line x1={top.x} y1={top.y} x2={label.x} y2={label.y} stroke={colour} stroke-width="1.5" />
				<circle cx={dot.x} cy={dot.y} r="3.5" fill={colour} stroke="#111827" stroke-width="1.5" />
			</g>
		{/each}
	</svg>
	{#each guides as { label, height }, i (i)}
		<div
			class="pointer-events-none fixed z-30 -translate-x-1/2 -translate-y-1/2 tabular-nums {CHIP}"
			style="left:{label.x}px;top:{label.y}px"
			data-testid="elevation"
		>
			{Number(height.toFixed(1))} m
		</div>
	{/each}
{/if}
{#each measurements as { x, y, label }, i (i)}
	<div
		class="pointer-events-none fixed z-30 -translate-x-1/2 -translate-y-1/2 tabular-nums {CHIP}"
		style="left:{x}px;top:{y}px"
		data-testid="readout"
	>
		<span class={NOTE}>{label}</span>
	</div>
{/each}
