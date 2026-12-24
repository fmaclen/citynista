<script lang="ts">
	import { setEditorContext } from '#lib/editor.svelte.ts';
	import EditorToolbar from '#lib/components/EditorToolbar.svelte';
	import CityBar from '#lib/components/CityBar.svelte';
	import FpsCounter from '#lib/components/FpsCounter.svelte';
	import LaneEditor from '#lib/components/LaneEditor.svelte';
	import ControlBadges from '#lib/components/ControlBadges.svelte';
	import PicturePanel from '#lib/components/PicturePanel.svelte';
	import Readout from '#lib/components/Readout.svelte';
	import { untrack } from 'svelte';
	import { takeWork } from '#lib/road-model/work.ts';

	let containerElement: HTMLDivElement;
	const editor = setEditorContext();

	$effect(() => {
		if (!containerElement) return;

		untrack(() => {
			const params = new URLSearchParams(window.location.search);
			const topdown = params.has('topdown');
			const example = params.get('example');
			const cam = params.get('cam');

			void (async () => {
				// Skip loading the default city when an example is deep-linked.
				await editor.init(containerElement, !example);
				if (topdown) editor.sceneManager.setTopDown();

				if (example) {
					// ?example=<id> opens a read-only example, untouched.
					await editor.openExample(example);
				} else if (!topdown) {
					editor.restoreCityCamera();
				}

				// ?stats exposes render costs and work counts (road-model/work.ts)
				// for headless/headed perf runs.
				if (params.has('stats')) {
					const w = window as Window & {
						__renderStats?: () => unknown;
						__renderFrame?: () => number;
						__perfMove?: (what: string) => void;
						__work?: typeof takeWork;
					};
					w.__renderStats = () => editor.renderStats();
					w.__renderFrame = () => editor.sceneManager.renderer.info.render.frame;
					w.__perfMove = (what) => editor.perfMove(what);
					w.__work = takeWork;
				}

				// ?model exposes the road model the drawing runs on, for scripts.
				if (params.has('model')) {
					const w = window as Window & {
						__roadModel?: () => unknown;
						__graph?: () => unknown;
						__ghostGraph?: () => unknown;
						__ghostModel?: () => unknown;
						__ghostLook?: () => unknown;
						__editorLook?: () => unknown;
					};
					w.__roadModel = () => editor.roadRenderer.derived?.place;
					w.__graph = () => editor.graph.toJSON();
					w.__ghostGraph = () => editor.ghost?.graph.toJSON();
					w.__ghostModel = () => editor.ghost?.renderer.derived?.place;
					w.__ghostLook = () => ({
						arrow: editor.ghost?.arrow ?? null,
						blocked: editor.ghost?.blocked ?? false
					});
					// What the editor shows over the map: the lane lit from the
					// panel, the handle lit for its state, a node's setback guides,
					// the nodes shown, the crosswalks outlined, the loose ends
					// marked, the selected roads' bands, the Crosswalk tool's preview,
					// the roads a held move shows refused, the connector's movements
					// lit, the key hints listed, the numbers on the map, the lanes a
					// road being drawn would join, the pictures selected.
					w.__editorLook = () => ({
						lane: editor.highlightedLane,
						nodes: editor.nodeRenderer.shown,
						crosswalks: editor.crosswalkRenderer.shown,
						preview: editor.crosswalkPreview,
						loose: editor.nodeRenderer.loose,
						handle: editor.litHandle,
						guides: editor.guideRenderer.shown,
						offsetGuides: editor.selectionRenderer.offsetGuides.shown,
						selection: editor.selectionRenderer.shown,
						refused: editor.selectionRenderer.refusedShown,
						movements: editor.connectionRenderer.lit,
						hints: editor.hints,
						readout: editor.readout,
						joined: editor.selectionRenderer.joinedShown,
						pictures: [...editor.selectedPictures]
					});
				}

				// ?cam=x,z,zoom is a headless-screenshot override (top-down, no persist).
				if (cam) {
					const [x, z, zoom] = cam.split(',').map(Number);
					if ([x, z, zoom].every((n) => Number.isFinite(n))) {
						editor.sceneManager.setScreenshotCamera(x, z, zoom);
					}
				}
			})();
		});

		return () => {
			editor.dispose();
		};
	});
</script>

<svelte:head>
	<title>Citynista</title>
</svelte:head>

<div class="h-screen w-screen overflow-hidden bg-[#2a2a2a]">
	<EditorToolbar />
	<FpsCounter />
	<CityBar />
	<LaneEditor />
	<PicturePanel />
	<ControlBadges />
	<Readout />
	<div bind:this={containerElement} class="h-full w-full"></div>
</div>
