import * as THREE from 'three';
import { getContext, setContext, untrack } from 'svelte';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { fromPage, pageHasKeyboard } from './utils';
import { Graph } from './core/graph';
import { watchGrades } from './core/crossings';
import { drawIndex } from './modes/draw-index';
import { CLEARANCE, heightAlong, nodeHeight } from './core/elevation';
import { CityStore, loadExample } from './core/city-store';
import type { Brush, CameraState, CityRecord, CitySummary, GraphData, Lane } from './core/types';
import {
	cloneLanes,
	defaultHotbar,
	HOTBAR_SIZE,
	reverseLanes,
	laneLayout,
	getTotalWidth
} from './core/lane-template';
import { join, joinPlan } from './core/join';
import { folded, nodePoint, type Pt } from './core/road-line';
import { projectAlong } from './geometry/alignment';
import { segmentEnds } from './core/attach';
import type { Measure } from './core/measure';
import type { Control } from './road-model/model';
import { SceneManager, GRID_SUB } from './rendering/scene.svelte';
import { NodeRenderer, type NodeTone } from './rendering/node-renderer';
import { CrosswalkRenderer } from './rendering/crosswalk-renderer';
import { widthHandles } from './modes/crosswalk';
import {
	drawnCrosswalks,
	mouthZebras,
	removeCrosswalk,
	type DrawnCrosswalk,
	type PickedCrosswalk
} from './core/crosswalks';
import { RoadRenderer } from './rendering/road-renderer';
import { COLOURS } from './rendering/road-palette';
import { Unfolding } from './rendering/unfolding';
import { SelectionRenderer } from './rendering/selection-renderer';
import { HandleRenderer } from './rendering/handle-renderer';
import { GuideRenderer } from './rendering/guide-renderer';
import { ConnectionRenderer } from './rendering/connection-renderer';
import { OFFSET_HANDLE, hitsHandle } from './rendering/handle-shapes';
import { NODE_RING_PX, type HandleState } from './rendering/editor-palette';
import { DRAW_STYLES, type DrawStyle, type ModeHandlers, type Mode } from './modes/types';
import { offsetHandle, type OffsetHandle } from './modes/offset';
import { setbackHandles, type SetbackHandle } from './modes/setback';
import { setupDrawMode } from './modes/draw';
import { setupCircleMode } from './modes/circle';
import { setupSelectMode } from './modes/select';
import { setupBulldozeMode } from './modes/bulldoze';
import { setupSplitMode } from './modes/split';
import { setupConnectorMode, type ConnectorEndpoint } from './modes/connector';
import { setupPlaceMode } from './modes/place';
import { addPictures, imagesIn } from './pictures';
import { sweepImages } from './core/shelf';
import { mix } from './road-model/geometry';
import { PictureRenderer, type PictureTone } from './rendering/picture-renderer';
import {
	copySegments,
	copySelection,
	paste,
	type Clipboard,
	type SegmentClipboard
} from './clipboard';

export type HandleRef =
	| { kind: 'curve'; segmentId: string }
	| { kind: 'taper' | 'offset' | 'crossing' | 'width' | 'corner' | 'turn'; index: number };

type SelectionSnapshot = {
	nodes: string[];
	segments: string[];
	crosswalk: string | null;
	pictures: string[];
};

const EDITOR_CONTEXT_KEY = Symbol('editor');

const HOTBAR_KEY = 'citynista:hotbar';
const CAMERA_MOVED_KEY = 'citynista:camera-moved';
const HEIGHT_CHANGED_KEY = 'citynista:height-changed';
const DRAW_STYLE_KEY = 'citynista:draw-style';
const GRID_KEY = 'citynista:grid';
// How long to wait for the browser's own paste after the keys for it.
const PASTE_MS = 100;
const COPIED = 'Citynista';
// A city with more streets than this opens a batch at a time.
const LARGE = 800;

function remember(key: string, value: string) {
	try {
		localStorage.setItem(key, value);
	} catch {
		// Preferences can stay in memory when storage is full. City saves report failures.
	}
}

function storedHotbar() {
	try {
		const raw = localStorage.getItem(HOTBAR_KEY);
		const stored: unknown = raw ? JSON.parse(raw) : null;
		return Array.isArray(stored) && stored.length === HOTBAR_SIZE
			? (stored as (Brush | null)[])
			: null;
	} catch {
		return null;
	}
}

function storedDrawStyle() {
	try {
		const stored = localStorage.getItem(DRAW_STYLE_KEY);
		return DRAW_STYLES.find((style) => style === stored) ?? 'straight';
	} catch {
		return 'straight';
	}
}

export class Editor {
	graph = new Graph();
	private cityStore = new CityStore();
	cities = $state<CitySummary[]>([]);
	currentCityId = $state('');
	currentCityName = $state('');
	currentExampleId = $state<string | null>(null);
	saveAsOpen = $state(false);
	dirty = $state(false);
	saveError = $state<string | null>(null);
	private savedState = '';
	private cityCamera: CameraState | null = null;
	gridEnabled = $state(false);
	readonly gridSize = GRID_SUB;
	gridPoint(x: number, y: number) {
		if (!this.gridEnabled) return { x, y };
		const g = this.gridSize;
		return { x: Math.round(x / g) * g, y: Math.round(y / g) * g };
	}
	sceneManager!: SceneManager;
	nodeRenderer!: NodeRenderer;
	crosswalkRenderer!: CrosswalkRenderer;
	roadRenderer!: RoadRenderer;
	// The streets of a large city that has just opened, while it is being drawn.
	private unfolding: Unfolding | null = null;
	showConnections = $state(false);
	selectionRenderer!: SelectionRenderer;
	taperRenderer!: HandleRenderer;
	guideRenderer!: GuideRenderer;
	offsetRenderer!: HandleRenderer;
	crossingRenderer!: HandleRenderer;
	widthRenderer!: HandleRenderer;
	private pictures!: PictureRenderer;
	currentOffsetHandle: OffsetHandle | null = null;
	// The footprint before this selection's consecutive lane edits. A second
	// drag can still return to the same center or align the opposite edge.
	offsetOrigin: { width: number; by: number } | null = null;
	connectionRenderer!: ConnectionRenderer;
	currentTaperHandles: SetbackHandle[] = [];
	litHandle: { ref: HandleRef; state: HandleState } | null = null;
	crosswalkPreview: { band: { x: number; y: number }[] | null; blocked: boolean } | null = null;
	readout = $state.raw<Measure[]>([]);
	elevationCursor = $state.raw<{ x: number; y: number; height: number; explicit: boolean } | null>(
		null
	);
	connectorNodeId: string | null = null;
	connectorEndpoints: ConnectorEndpoint[] = [];
	controlBadges = $state<{ key: string; control: Control; x: number; y: number }[]>([]);

	mode = $state<Mode>('select');
	hotbar = $state<(Brush | null)[]>(storedHotbar() ?? defaultHotbar());
	activeSlot = $state(0);
	continuationBrush = $state<Brush | null>(null);
	activeBrush = $derived(this.continuationBrush ?? this.hotbar[this.activeSlot]);
	drawStyle = $state<DrawStyle>(storedDrawStyle());
	// Where a road was started, while the draw style changes.
	private carriedStart: Pt | null = null;
	private pendingDrawAnchor: string | null = null;
	ghost: {
		graph: Graph;
		renderer: RoadRenderer;
		arrow: { at: { x: number; y: number }; dir: { x: number; y: number } } | null;
		blocked: boolean;
	} | null = null;
	fps = $state(0);
	canUndo = $state(false);
	canRedo = $state(false);
	selectedNodes = new SvelteSet<string>();
	selectedSegments = new SvelteSet<string>();
	selectedPictures = new SvelteSet<string>();
	private hoveredPicture: string | null = null;
	private pictureRevision = $state(0);
	pickedPictures = $derived.by(() => {
		void this.pictureRevision;
		return [...this.selectedPictures].flatMap((id) => {
			const picture = this.graph.pictures.get(id);
			return picture ? [{ ...picture }] : [];
		});
	});
	// While setting a picture's size: the marked ends of something in it.
	measuring = $state.raw<Pt[] | null>(null);
	pendingPlacement: SegmentClipboard | null = null;
	private graphRevision = $state(0);
	laneWarning = $state('');
	moveWarning = $state('');
	joinableNodeId = $derived.by(() => {
		void this.graphRevision;
		if (this.selectedNodes.size !== 1 || this.selectedSegments.size !== 0) return null;
		const nodeId = [...this.selectedNodes][0];
		return joinPlan(this.graph, nodeId) ? nodeId : null;
	});
	pickableLanes = $derived.by(() => {
		void this.graphRevision;
		const segments = [...this.selectedSegments]
			.map((id) => this.graph.segments.get(id))
			.filter((segment) => segment !== undefined);
		if (segments.length === 0) return null;
		const key = segments[0].lanesKey;
		if (!segments.every((segment) => segment.lanesKey === key)) return null;
		return segments[0].lanes;
	});
	laneSource = $derived.by(() => {
		if (this.selectedSegments.size > 0) {
			const lanes = this.pickableLanes;
			if (!lanes) return 'mixed' as const;
			return { lanes };
		}
		if (this.mode === 'draw' && !this.continuationBrush) {
			const brush = this.hotbar[this.activeSlot];
			return { lanes: brush?.lanes ?? [] };
		}
		return null;
	});
	highlightedLane = $state<number | null>(null);
	highlightedEdge = $state<number | null>(null);
	private drawing = $derived(this.mode === 'draw' && (this.activeBrush?.lanes.length ?? 0) > 0);
	private building = $derived(this.drawing || this.mode === 'circle');
	private drawMode = $derived(laneLayout(this.activeBrush?.lanes ?? []).primary);

	private modeHandlers: ModeHandlers | null = null;
	private handled = $state(0);
	private handledInput() {
		this.handled++;
		this.sceneManager.invalidate();
	}
	private blockedGrade = $state(false);
	hints = $derived.by(() => {
		void this.handled;
		if (this.blockedGrade)
			return [{ keys: [], warning: true, label: `Leave ${CLEARANCE} m between roads` }];
		return this.modeHandlers?.hints?.() ?? [];
	});
	elevationNodes = $derived.by(() => {
		void this.graphRevision;
		const ids = new SvelteSet(this.selectedNodes);
		for (const id of this.selectedSegments) {
			const road = this.graph.segments.get(id);
			if (road) ids.add(road.startNodeId).add(road.endNodeId);
		}
		return [...ids].flatMap((id) => {
			const node = this.graph.nodes.get(id);
			return node && !node.joined && !node.crosswalk ? [node] : [];
		});
	});
	drawPointer: { x: number; y: number } | null = null;
	cameraMoved = $state(false);
	private heightChanged = $state(false);
	// Until the keys have been used once.
	heightHint = $derived(
		this.heightChanged ? [] : [{ keys: ['PgUp', 'PgDn'], label: 'Raise or lower' }]
	);
	pressedOnCanvas = false;
	private readonly handleKeyUp = (e: KeyboardEvent) => {
		if (!this.modeHandlers?.onKeyUp || !fromPage(e)) return;
		this.modeHandlers.onKeyUp(e);
		this.handledInput();
	};
	private boundKeyDown: ((e: KeyboardEvent) => void) | null = null;
	private boundHistoryKeyDown: ((e: KeyboardEvent) => void) | null = null;
	private boundMouseUp: ((e: MouseEvent) => void) | null = null;
	private boundClipboardKeyDown: ((e: KeyboardEvent) => void) | null = null;
	private hoveredNodeId: string | null = null;
	private hoveredSegmentId: string | null = null;
	selectedCrosswalk: string | null = null;
	private hoveredCrosswalk: string | null = null;
	private clipboard: Clipboard | null = null;

	private undoStack: string[] = [];
	private redoStack: string[] = [];
	private presentState = '';
	private restoringHistory = false;

	constructor() {
		$effect(() => {
			const mode = this.mode;
			void this.drawing;
			void this.drawMode;
			untrack(() => this.setupMode(mode));
		});
		$effect(() => {
			const building = this.building;
			untrack(() => this.nodeRenderer?.update(this.graph, building));
		});
		$effect(() => {
			const style = this.drawStyle;
			if (style === storedDrawStyle()) return;
			remember(DRAW_STYLE_KEY, style);
		});
	}

	private initialized = false;

	// An example link must bypass the last saved city.
	async init(container: HTMLElement, loadCurrent = true) {
		if (this.initialized) return;
		this.initialized = true;

		this.sceneManager = new SceneManager(container, (fps) => {
			this.fps = fps;
		});
		const { scene, screenSized } = this.sceneManager;
		this.nodeRenderer = new NodeRenderer(
			scene,
			screenSized,
			this.sceneManager.beforeFrame,
			this.sceneManager.camera
		);
		this.crosswalkRenderer = new CrosswalkRenderer(scene, this.sceneManager.beforeFrame);
		this.roadRenderer = new RoadRenderer(scene);
		scene.background = new THREE.Color(COLOURS.ground);
		this.selectionRenderer = new SelectionRenderer(
			this.graph,
			scene,
			screenSized,
			this.sceneManager.beforeFrame
		);
		this.taperRenderer = new HandleRenderer(scene, screenSized, 'taper');
		this.guideRenderer = new GuideRenderer(scene, this.sceneManager.beforeFrame);
		this.offsetRenderer = new HandleRenderer(scene, screenSized, 'offset');
		this.crossingRenderer = new HandleRenderer(scene, screenSized, 'crossing');
		this.widthRenderer = new HandleRenderer(scene, screenSized, 'taper');
		this.pictures = new PictureRenderer(
			scene,
			this.sceneManager.beforeFrame,
			this.sceneManager.invalidate,
			this.sceneManager.pixelAngle
		);
		let wpp = 0;
		this.sceneManager.beforeFrame.add((now) => {
			if (now === wpp) return;
			wpp = now;
			this.selectionRenderer.resizeGuides(now);
			if (this.selectedCrosswalk) this.widthRenderer.show(widthHandles(this));
		});
		this.connectionRenderer = new ConnectionRenderer(scene, screenSized);

		if (loadCurrent) this.loadSavedData();
		void sweepImages((key) => this.cityStore.mentions(key));
		this.presentState = this.savedState = JSON.stringify(this.graph.toJSON());
		this.graph.onSaved = (serialized) => this.recordHistory(serialized);
		this.sceneManager.onCameraPersist = () => this.saveCameraToCache();
		this.gridEnabled = localStorage.getItem(GRID_KEY) === '1';
		this.cameraMoved = localStorage.getItem(CAMERA_MOVED_KEY) === '1';
		this.heightChanged = localStorage.getItem(HEIGHT_CHANGED_KEY) === '1';
		this.sceneManager.setGridVisible(this.gridEnabled);
		this.setupCanvasEvents();
		this.setupHistoryKeys();
		this.setupClipboardKeys();
		window.addEventListener('beforeunload', this.warnUnsaved);
		// The mode effect already ran before init; install the default mode now.
		this.setupMode(this.mode);
	}

	private recordHistory(serialized: string) {
		if (this.restoringHistory || serialized === this.presentState) return;
		this.undoStack.push(this.presentState);
		if (this.undoStack.length > 100) this.undoStack.shift();
		this.redoStack.length = 0;
		this.presentState = serialized;
		this.canUndo = true;
		this.canRedo = false;
		this.dirty = this.presentState !== this.savedState;
	}

	private warnUnsaved = (event: BeforeUnloadEvent) => {
		if (!this.dirty) return;
		event.preventDefault();
		event.returnValue = '';
	};

	confirmDiscard() {
		return !this.dirty || window.confirm('Discard unsaved changes?');
	}

	undo() {
		const previous = this.undoStack.pop();
		if (previous === undefined) return;
		this.redoStack.push(this.presentState);
		this.restoreState(previous);
	}

	// Takes back the last edit with no trace in redo (a draw cancelled after
	// its first click cut a road).
	discardLastEdit() {
		const previous = this.undoStack.pop();
		if (previous !== undefined) this.restoreState(previous);
	}

	redo() {
		const next = this.redoStack.pop();
		if (next === undefined) return;
		this.undoStack.push(this.presentState);
		this.restoreState(next);
	}

	toggleConnections() {
		this.showConnections = !this.showConnections;
		this.roadRenderer.setShowConnections(this.showConnections);
		this.sceneManager.invalidate();
	}

	toggleGrid() {
		this.gridEnabled = !this.gridEnabled;
		this.sceneManager.setGridVisible(this.gridEnabled);
		remember(GRID_KEY, this.gridEnabled ? '1' : '0');
	}

	activateSlot(index: number) {
		this.continuationBrush = null;
		this.activeSlot = index;
		this.armStyle();
	}

	private armStyle() {
		this.mode = this.drawStyle === 'circle' && this.hotbar[this.activeSlot] ? 'circle' : 'draw';
	}

	setDrawStyle(style: DrawStyle) {
		if (!this.activeBrush || style === this.drawStyle) return;
		this.drawStyle = style;
		const mode = style === 'circle' ? 'circle' : 'draw';
		if (this.mode === mode) {
			this.modeHandlers?.refresh?.();
			this.handledInput();
		} else {
			this.carriedStart = this.modeHandlers?.began?.() ?? null;
			this.mode = mode;
		}
	}

	cycleDrawStyle() {
		const at = DRAW_STYLES.indexOf(this.drawStyle);
		this.setDrawStyle(DRAW_STYLES[(at + 1) % DRAW_STYLES.length]);
	}

	cycleBrush(direction: number) {
		const filled = this.hotbar.flatMap((brush, i) => (brush ? [i] : []));
		if (filled.length === 0) return;
		const at = filled.indexOf(this.activeSlot);
		const next =
			filled[((((at < 0 ? 0 : at) + direction) % filled.length) + filled.length) % filled.length];
		this.continuationBrush = null;
		this.activeSlot = next;
		this.armStyle();
	}

	continueFromNode(nodeId: string) {
		const node = this.graph.nodes.get(nodeId);
		if (!node || node.connectedSegments.length !== 1) return;
		const segment = this.graph.segments.get(node.connectedSegments[0]);
		if (!segment) return;
		const atEnd = segment.endNodeId === nodeId;
		this.continuationBrush = {
			name: 'Continue road',
			lanes: atEnd ? cloneLanes(segment.lanes) : reverseLanes(segment.lanes)
		};
		this.pendingDrawAnchor = nodeId;
		this.clearSelection();
		this.mode = 'draw';
	}

	takeDrawAnchor(): string | null {
		const anchor = this.pendingDrawAnchor;
		this.pendingDrawAnchor = null;
		return anchor;
	}

	pickIntoSlot(index: number, lanes = this.pickableLanes) {
		if (!lanes) return;
		this.hotbar[index] = { name: 'Custom road', lanes: cloneLanes(lanes) };
		this.saveHotbar();
		this.continuationBrush = null;
		this.clearSelection();
		this.activeSlot = index;
		this.armStyle();
	}

	eyedrop() {
		const segment = this.hoveredSegmentId && this.graph.segments.get(this.hoveredSegmentId);
		if (!segment) return;
		const armed = this.mode === 'draw' && !this.continuationBrush;
		const index = armed ? this.activeSlot : this.hotbar.findIndex((brush) => !brush);
		if (index < 0) return;
		this.pickIntoSlot(index, segment.lanes);
	}

	editLanes(change: (lanes: Lane[]) => void, live = false) {
		const source = this.laneSource;
		if (!source || source === 'mixed') return;
		if (this.selectedSegments.size > 0) {
			this.editSelectedLanes(change, live);
		} else {
			const brush = this.hotbar[this.activeSlot] ?? { name: 'Custom road', lanes: [] };
			change(brush.lanes);
			this.hotbar[this.activeSlot] = brush.lanes.length > 0 ? brush : null;
			if (!live) this.saveHotbar();
		}
	}

	editSelectedLanes(change: (lanes: Lane[]) => void, live = false) {
		const roads = [...this.selectedSegments].flatMap((id) => this.graph.segments.get(id) ?? []);
		const width = roads[0]?.totalWidth;
		const refused = this.guardGrades();
		const accepted = this.graph.editSections(roads, change, (road, lanes) => {
			const next = getTotalWidth(lanes);
			return next <= road.totalWidth || !folded(this.graph, road, next);
		});
		this.laneWarning = accepted
			? ''
			: 'Inside edge folds over. Use a narrower lane or ease the bend.';
		if (!accepted) return;
		this.rebuildRoads();
		if (refused()) {
			this.blockedGrade = false;
			this.laneWarning = `Leave ${CLEARANCE} m between roads`;
			return;
		}
		if (roads.length === 1 && width !== roads[0].totalWidth && this.offsetOrigin?.by !== 0) {
			this.offsetOrigin = { width, by: 0 };
		}
		this.refreshSelectionVisuals();
		if (!live) this.graph.save();
	}

	closeLanes() {
		if (this.selectedSegments.size > 0) this.clearSelection();
		else this.mode = 'select';
	}

	highlightEdge(index: number | null) {
		if (this.highlightedEdge === index) return;
		this.highlightedEdge = index;
		if (index !== null) this.highlightedLane = null;
		this.refreshSelectionVisuals();
	}
	highlightLane(index: number | null) {
		if (this.highlightedLane === index && this.highlightedEdge === null) return;
		this.highlightedEdge = null;
		this.highlightedLane = index;
		this.refreshSelectionVisuals();
	}

	clearSlot(index: number) {
		if (!this.hotbar[index]) return;
		this.hotbar[index] = null;
		this.saveHotbar();
		if (this.activeSlot === index) this.mode = 'select';
	}

	private saveHotbar() {
		remember(HOTBAR_KEY, JSON.stringify(this.hotbar));
	}

	private restoreState(serialized: string) {
		this.laneWarning = '';
		this.restoringHistory = true;
		this.presentState = serialized;
		this.setupMode(this.mode);
		this.replaceGraph(JSON.parse(serialized), true);
		this.modeHandlers?.refresh?.();
		this.restoringHistory = false;
		this.canUndo = this.undoStack.length > 0;
		this.canRedo = this.redoStack.length > 0;
		this.dirty = this.presentState !== this.savedState;
	}

	private setupHistoryKeys() {
		this.boundHistoryKeyDown = (e: KeyboardEvent) => {
			if (!(e.metaKey || e.ctrlKey)) return;
			if (e.key.toLowerCase() === 's') {
				e.preventDefault();
				this.save();
				return;
			}
			if (e.key.toLowerCase() !== 'z' || !fromPage(e)) return;
			e.preventDefault();
			if (e.shiftKey) {
				this.redo();
			} else {
				this.undo();
			}
		};
		window.addEventListener('keydown', this.boundHistoryKeyDown);
	}

	private setupClipboardKeys() {
		this.boundClipboardKeyDown = (e: KeyboardEvent) => {
			if (e.key.toLowerCase() === 'i' && !e.metaKey && !e.ctrlKey && !e.altKey) {
				if (fromPage(e)) this.eyedrop();
				return;
			}
			if (!(e.metaKey || e.ctrlKey)) return;
			const key = e.key.toLowerCase();
			if ((key !== 'c' && key !== 'v' && key !== 'x') || !fromPage(e)) return;
			if (key === 'v') {
				// The browser follows this with what it has to paste, below. Not every
				// browser does when no field has the keyboard.
				clearTimeout(this.pasting);
				this.pastedEarly = false;
				this.pasting = setTimeout(() => {
					this.pasteCopied();
					this.pastedEarly = true;
				}, PASTE_MS);
				return;
			}
			const copied =
				key === 'x' && !this.selectedPictures.size ? copySegments(this) : copySelection(this);
			if (!copied) return;
			this.clipboard = copied;
			void navigator.clipboard?.writeText(COPIED).catch(() => {});
			if (key === 'x') this.deleteSelected();
		};
		window.addEventListener('keydown', this.boundClipboardKeyDown);
		window.addEventListener('copy', this.handleCopy);
		window.addEventListener('cut', this.handleCopy);
		window.addEventListener('paste', this.handlePaste);
		window.addEventListener('dragover', this.handleDragOver);
		window.addEventListener('drop', this.handleDrop);
	}

	private pasting: ReturnType<typeof setTimeout> | undefined;
	private pastedEarly = false;

	private pasteCopied() {
		if (this.clipboard) paste(this, this.clipboard);
	}

	// Leave a note on the computer's clipboard, or a picture copied before this
	// would still be the last thing on it. Some browsers refuse one of the two
	// ways to do that, here and on the key press.
	private readonly handleCopy = (e: ClipboardEvent) => {
		if (!this.clipboard || !pageHasKeyboard()) return;
		e.clipboardData?.setData('text/plain', COPIED);
		e.preventDefault();
	};

	private readonly handlePaste = (e: ClipboardEvent) => {
		if (!pageHasKeyboard()) return;
		clearTimeout(this.pasting);
		const images = imagesIn(e.clipboardData);
		if (images.length) void addPictures(this, images, this.pointed());
		else if (!this.pastedEarly) this.pasteCopied();
		this.pastedEarly = false;
	};

	private readonly handleDragOver = (e: DragEvent) => {
		if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
	};

	private readonly handleDrop = (e: DragEvent) => {
		if (!e.dataTransfer?.types.includes('Files')) return;
		e.preventDefault();
		void addPictures(this, imagesIn(e.dataTransfer), this.pointed(e));
	};

	// The spot on the map under the pointer, or the middle of the view.
	pointed(event?: MouseEvent): Pt {
		const pointer = event ? { x: event.clientX, y: event.clientY } : this.drawPointer;
		if (pointer) {
			const { x, z } = this.sceneManager.screenToWorld(pointer.x, pointer.y);
			return { x, y: z };
		}
		const { targetX: x, targetZ: y } = this.sceneManager.getCameraState();
		return { x, y };
	}

	startPlacement(clipboard: SegmentClipboard) {
		this.pendingPlacement = clipboard;
		if (this.mode === 'place') this.setupMode('place');
		else this.mode = 'place';
	}

	private loadSavedData() {
		const { city, stored } = this.cityStore.ensureCurrent();
		this.wrote(stored);
		this.currentCityId = city.id;
		this.currentCityName = city.name;
		this.cityCamera = this.readCameraCache(city.id) ?? city.camera;
		this.cities = this.cityStore.list();
		this.graph.fromJSON(city.graph);
		this.refreshPictures();
		this.rebuildRoads();
	}

	restoreCityCamera() {
		if (this.cityCamera) this.sceneManager.setCameraState(this.cityCamera);
	}

	save() {
		if (this.currentExampleId) {
			this.saveAsOpen = true;
			return;
		}
		if (!this.currentCityId) return;
		const saved = this.cityStore.save({
			id: this.currentCityId,
			name: this.currentCityName,
			graph: this.graph.toJSON(),
			camera: this.cameraForSave()
		});
		if (!this.wrote(saved)) return;
		// Recording the current city can fail on its own (storage full on boot),
		// so every successful save records it again: a reload reopens this city.
		// A city storage refused on boot is listed only from its first save.
		this.cityStore.setCurrentId(this.currentCityId);
		if (!this.cities.some((c) => c.id === this.currentCityId)) this.cities = this.cityStore.list();
		this.markSaved();
	}

	saveAs(name: string) {
		const city = this.cityStore.create(name, this.graph.toJSON(), this.cameraForSave());
		if (!this.wrote(city)) return false;
		this.saveAsOpen = false;
		this.cityStore.setCurrentId(city.id);
		this.currentExampleId = null;
		this.currentCityId = city.id;
		this.currentCityName = city.name;
		this.cities = this.cityStore.list();
		this.markSaved();
		return true;
	}

	private wrote<T>(result: T | null | false): result is T {
		this.saveError = result ? null : "Couldn't save: this browser's storage is full";
		return !!result;
	}

	private markSaved() {
		this.saveCameraToCache();
		this.savedState = this.presentState;
		this.dirty = false;
	}

	// Keep camera movement independent of map edits and undo history.
	private cameraForSave() {
		if (this.sceneManager && !this.sceneManager.isDeterministicCamera()) {
			this.cityCamera = this.sceneManager.getCameraState();
		}
		return this.cityCamera;
	}

	private saveCameraToCache() {
		if (!this.currentCityId || !this.sceneManager) return;
		if (this.sceneManager.isDeterministicCamera()) return;
		remember(
			`citynista:cam:${this.currentCityId}`,
			JSON.stringify(this.sceneManager.getCameraState())
		);
	}

	private readCameraCache(id: string): CameraState | null {
		try {
			const raw = localStorage.getItem(`citynista:cam:${id}`);
			return raw ? (JSON.parse(raw) as CameraState) : null;
		} catch {
			return null;
		}
	}

	private clearHistory() {
		this.undoStack.length = 0;
		this.redoStack.length = 0;
		this.presentState = this.savedState = JSON.stringify(this.graph.toJSON());
		this.canUndo = false;
		this.canRedo = false;
		this.dirty = false;
	}

	private openCity(city: CityRecord) {
		this.cityStore.setCurrentId(city.id);
		this.currentExampleId = null;
		this.currentCityId = city.id;
		this.currentCityName = city.name;
		this.showCity(city, this.readCameraCache(city.id) ?? city.camera);
	}

	private showCity(city: CityRecord, camera: CameraState | null) {
		this.cityCamera = camera;
		// In ?topdown / screenshot mode the camera is fixed deterministically — don't
		// clobber it with the city's saved view (or the e2e screen coords drift).
		if (!this.sceneManager.isDeterministicCamera()) {
			if (camera) this.sceneManager.setCameraState(camera);
			else this.sceneManager.resetCamera();
		}
		this.replaceGraph(city.graph);
		this.clearHistory();
		this.saveError = null;
		this.cities = this.cityStore.list();
	}

	async openExample(id: string) {
		const example = await loadExample(id);
		if (!example) return;
		this.currentExampleId = id;
		this.currentCityId = '';
		this.currentCityName = example.name;
		this.showCity(example, example.camera);
	}

	renameCity(name: string) {
		const trimmed = name.trim();
		if (!trimmed || this.currentExampleId || !this.currentCityId) return;
		if (!this.wrote(this.cityStore.rename(this.currentCityId, trimmed))) return;
		this.currentCityName = trimmed;
		this.cities = this.cityStore.list();
	}

	newCity(name: string) {
		const city = this.cityStore.create(name);
		if (!this.wrote(city)) return false;
		this.openCity(city);
		return true;
	}

	loadCityById(id: string) {
		if (id === this.currentCityId) return;
		const stored = this.cityStore.load(id);
		if (stored) this.openCity(stored);
	}

	deleteCurrentCity() {
		if (!this.currentCityId) return;
		this.cityStore.remove(this.currentCityId);
		const remaining = this.cityStore.list();
		const next = remaining.length > 0 ? this.cityStore.load(remaining[0].id) : null;
		if (next) this.openCity(next);
		else this.newCity('untitled');
	}

	private perfStep = 0.5;
	perfMove(what: string) {
		const busiest = [...this.graph.nodes.values()].reduce((a, b) =>
			b.connectedSegments.length > a.connectedSegments.length ? b : a
		);
		if (what !== 'unchanged') {
			busiest.x += this.perfStep;
			this.perfStep = -this.perfStep;
		}
		this.rebuildRoads();
	}

	renderStats() {
		const { scene, camera, renderer } = this.sceneManager;
		let meshes = 0;
		let triangles = 0;
		scene.traverse((object) => {
			if (!(object instanceof THREE.Mesh) || !object.visible) return;
			meshes++;
			const index = object.geometry.index;
			triangles +=
				(index ? index.count : (object.geometry.getAttribute('position')?.count ?? 0)) / 3;
		});
		let t = performance.now();
		for (let i = 0; i < 20; i++) renderer.render(scene, camera);
		const renderMs = (performance.now() - t) / 20;
		const calls = renderer.info.render.calls;
		t = performance.now();
		this.rebuildRoads();
		const unchangedUpdateMs = performance.now() - t;
		const busiest = [...this.graph.nodes.values()].reduce((a, b) =>
			b.connectedSegments.length > a.connectedSegments.length ? b : a
		);
		busiest.x += 0.5;
		t = performance.now();
		this.rebuildRoads();
		const oneNodeMovedMs = performance.now() - t;
		busiest.x -= 0.5;
		this.rebuildRoads();
		t = performance.now();
		this.roadRenderer.update(this.graph);
		const roadsOnlyUpdateMs = performance.now() - t;
		this.roadRenderer.clear();
		t = performance.now();
		this.rebuildRoads();
		const fullRebuildMs = performance.now() - t;
		return {
			meshes,
			triangles: Math.round(triangles),
			calls,
			renderMs,
			unchangedUpdateMs,
			roadsOnlyUpdateMs,
			oneNodeMovedMs,
			fullRebuildMs
		};
	}

	rebuildRoads() {
		this.graphRevision++;
		this.sceneManager.invalidate();
		this.roadRenderer.update(this.graph, this.unfolding ?? undefined);
		this.refreshTaperHandles();
		this.refreshOffsetHandle();
		this.refreshCrosswalks();
		this.nodeRenderer.update(this.graph, this.building);
	}

	crosswalks = $derived.by((): (DrawnCrosswalk | PickedCrosswalk)[] => {
		void this.graphRevision;
		const { derived, scene } = this.roadRenderer;
		return [...drawnCrosswalks(derived), ...mouthZebras(scene)];
	});

	heightOf(id: string | null | undefined) {
		const node = id && this.graph.nodes.get(id);
		return node ? nodeHeight(this.graph, node) : 0;
	}

	crosswalkSurface(cw: { road: string } | { node: string } | null) {
		// A junction keeps ownership when its zebra slides up a ramp.
		if (cw && 'road' in cw) {
			const road = this.graph.segments.get(cw.road);
			const path = this.roadRenderer.derived?.roadsById.get(cw.road)?.path;
			if (road && path) {
				const grade = heightAlong(this.graph, road);
				return (point: Pt) => grade(path.from + projectAlong(path, point));
			}
		}
		const level = cw && 'node' in cw ? this.heightOf(cw.node) : 0;
		return () => level;
	}

	private refreshCrosswalks() {
		const list = this.selectedCrosswalk || this.hoveredCrosswalk ? this.crosswalks : [];
		const find = (key: string | null) => list.find((cw) => cw.key === key) ?? null;
		const selected = find(this.selectedCrosswalk);
		this.selectedCrosswalk = selected?.key ?? null;
		const hovered = this.hoveredCrosswalk === selected?.key ? null : find(this.hoveredCrosswalk);
		this.crosswalkRenderer.show('selected', selected, this.crosswalkSurface(selected));
		this.widthRenderer.show(widthHandles(this));
		this.crosswalkRenderer.show(
			'hover',
			hovered,
			this.crosswalkSurface(hovered),
			this.mode === 'bulldoze' ? 'danger' : 'hover'
		);
	}

	selectCrosswalk(key: string | null) {
		if (key) this.clearSelection();
		this.selectedCrosswalk = key;
		this.refreshCrosswalks();
	}

	private dropCrosswalks() {
		if (this.selectedCrosswalk) this.selectCrosswalk(null);
		for (const id of this.selectedNodes)
			if (this.graph.nodes.get(id)?.crosswalk) this.deselectNode(id);
	}

	setHoveredCrosswalk(key: string | null) {
		if (this.hoveredCrosswalk === key) return;
		this.hoveredCrosswalk = key;
		this.refreshCrosswalks();
	}

	nodeRingRadius() {
		return NODE_RING_PX * this.sceneManager.worldPerPixel();
	}

	private setupCanvasEvents() {
		const canvas = this.sceneManager.getCanvas();

		// Camera gestures are consumed first. Listen on window so releasing over a panel ends the drag.
		canvas.addEventListener('mousedown', (e) => {
			this.drawPointer = { x: e.clientX, y: e.clientY };
			if (this.sceneManager.isCameraPanning()) return;
			this.blockedGrade = false;
			this.pressedOnCanvas = true;
			this.modeHandlers?.onMouseDown?.(e);
			this.handledInput();
		});
		canvas.addEventListener('mousemove', (e) => {
			this.drawPointer = { x: e.clientX, y: e.clientY };
			if (this.sceneManager.isCameraPanning()) return this.cameraDragged();
			if (this.modeHandlers?.onMouseMove?.(e) !== false) this.handledInput();
		});
		this.boundMouseUp = (e: MouseEvent) => {
			if (!this.pressedOnCanvas) return;
			this.pressedOnCanvas = false;
			this.modeHandlers?.onMouseUp?.(e);
			this.handledInput();
		};
		window.addEventListener('mouseup', this.boundMouseUp);
		canvas.addEventListener('dblclick', (e) => {
			if (this.sceneManager.isCameraPanning()) return;
			this.modeHandlers?.onDoubleClick?.(e);
			this.handledInput();
		});
	}

	private cameraDragged() {
		if (this.cameraMoved) return;
		this.cameraMoved = true;
		remember(CAMERA_MOVED_KEY, '1');
	}

	private setupMode(mode: Mode) {
		if (!this.sceneManager) return;
		const start = this.carriedStart;
		this.carriedStart = null;

		if (this.modeHandlers?.cleanup) {
			this.modeHandlers.cleanup();
		}
		if (this.boundKeyDown) {
			window.removeEventListener('keydown', this.boundKeyDown);
			window.removeEventListener('keyup', this.handleKeyUp);
			this.boundKeyDown = null;
		}
		if (mode !== 'connector' && this.connectorNodeId) {
			this.closeConnector();
			this.rebuildRoads();
		}

		this.clearSelection();
		this.setHoveredNode(null);
		this.setHoveredSegment(null);
		this.setHoveredPicture(null);
		if (mode !== 'place') this.pendingPlacement = null;
		if (mode !== 'draw' && mode !== 'circle') this.continuationBrush = null;
		if (mode === 'draw' && this.activeBrush && this.drawStyle === 'circle')
			this.drawStyle = 'straight';
		if (mode === 'circle') this.drawStyle = 'circle';
		this.modeHandlers = null;

		if (mode === 'draw') {
			this.modeHandlers = this.drawing
				? setupDrawMode(this)
				: {
						onKeyDown: (event) => {
							if (event.key === 'Escape') this.mode = 'select';
						}
					};
		} else if (mode === 'circle') {
			this.modeHandlers = setupCircleMode(this);
		} else if (mode === 'bulldoze') {
			this.modeHandlers = setupBulldozeMode(this);
		} else if (mode === 'split' || mode === 'crosswalk') {
			this.modeHandlers = setupSplitMode(this, mode === 'crosswalk');
		} else if (mode === 'connector') {
			this.modeHandlers = setupConnectorMode(this);
		} else if (mode === 'place') {
			this.modeHandlers = setupPlaceMode(this);
		} else {
			this.modeHandlers = setupSelectMode(this);
		}
		if (start) this.modeHandlers?.begin?.(start);

		if (this.modeHandlers?.onKeyDown) {
			const handler = this.modeHandlers.onKeyDown;
			// Mode shortcuts (Delete, Escape...) must not fire while typing in
			// the lane panel or other UI controls.
			this.boundKeyDown = (e) => {
				if (!fromPage(e)) return;
				this.blockedGrade = false;
				if (
					(e.key === 'PageUp' || e.key === 'PageDown') &&
					this.modeHandlers?.adjustElevation &&
					(this.building || this.elevationNodes.length)
				) {
					e.preventDefault();
					this.heightChanged = true;
					remember(HEIGHT_CHANGED_KEY, '1');
					this.modeHandlers.adjustElevation(e.key === 'PageUp' ? 1 : -1);
					this.handledInput();
					return;
				}
				handler(e);
				this.handledInput();
			};
			window.addEventListener('keydown', this.boundKeyDown);
			window.addEventListener('keyup', this.handleKeyUp);
		}
		if (!this.sceneManager.getCanvas().matches(':hover')) this.drawPointer = null;
		if (this.building && this.drawPointer) this.modeHandlers?.refresh?.();
		this.handledInput();
	}

	addSelection(nodes: string[], segments: string[]) {
		if (!nodes.length && !segments.length) return;
		this.dropCrosswalks();
		this.dropPictures();
		for (const id of nodes) this.selectedNodes.add(id);
		for (const id of segments) this.selectedSegments.add(id);
		if (this.selectedSegments.size > 1) this.offsetOrigin = null;
		this.refreshRevealedNodes();
		if (nodes.length) this.refreshTaperHandles();
		if (segments.length) this.refreshSelectionVisuals();
	}

	// Pictures are picked on their own: roads and pictures are never both selected.
	selectPictures(ids: string[]) {
		if (this.selectedNodes.size || this.selectedSegments.size || this.selectedCrosswalk)
			this.clearSelection();
		this.stopMeasuring();
		for (const id of ids) if (this.graph.pictures.has(id)) this.selectedPictures.add(id);
		this.refreshPictures();
	}

	deselectPicture(id: string) {
		this.stopMeasuring();
		this.selectedPictures.delete(id);
		this.refreshPictures();
	}

	private dropPictures() {
		this.stopMeasuring();
		if (!this.selectedPictures.size) return;
		this.selectedPictures.clear();
		this.refreshPictures();
	}

	startMeasuring() {
		this.measure([]);
		this.refreshPictures();
	}

	// `to` is where the second end would go.
	measure(ends: Pt[], to?: Pt) {
		this.measuring = ends;
		const [a, b] = to ? [...ends, to] : ends;
		this.pictures.measure(a && b ? [a, b] : ends);
		this.readout =
			a && b ? [{ kind: 'ruler', value: Math.hypot(b.x - a.x, b.y - a.y), ...mix(a, b, 0.5) }] : [];
	}

	stopMeasuring() {
		if (!this.measuring) return;
		this.measuring = null;
		this.pictures.measure([]);
		this.readout = [];
		this.refreshPictures();
	}

	setHoveredPicture(id: string | null) {
		if (this.hoveredPicture === id) return false;
		this.hoveredPicture = id;
		this.refreshPictures();
		return true;
	}

	refreshPictures() {
		this.pictureRevision++;
		const tones = new SvelteMap<string, PictureTone>();
		if (this.hoveredPicture)
			tones.set(this.hoveredPicture, this.mode === 'bulldoze' ? 'danger' : 'hover');
		for (const id of this.selectedPictures) tones.set(id, 'selected');
		this.pictures.update(this.graph.pictures.values(), tones, this.heldPicture());
		this.sceneManager.invalidate();
	}

	// The one selected picture, when it can be sized and turned by its corners.
	heldPicture() {
		const [id, more] = this.selectedPictures;
		const picture = more || this.measuring ? undefined : this.graph.pictures.get(id);
		return picture && !picture.locked ? picture : null;
	}

	savePictures() {
		this.refreshPictures();
		this.graph.save();
	}

	selectNode(nodeId: string) {
		this.addSelection([nodeId], []);
	}

	deselectNode(nodeId: string) {
		this.selectedNodes.delete(nodeId);
		this.refreshRevealedNodes();
		this.refreshTaperHandles();
	}

	refreshTaperHandles() {
		const shown = setbackHandles(this);
		this.currentTaperHandles = shown?.handles ?? [];
		if (shown) {
			this.taperRenderer.show(
				shown.handles.map((h) => ({ at: h.handle, dir: h.dir, height: h.height }))
			);
			this.guideRenderer.show(shown.guides, shown.guideHeights);
		} else {
			this.taperRenderer?.clear();
			this.guideRenderer?.clear();
		}
	}

	// Every way out of the connector comes through here (Escape or a click on
	// empty ground, another mode picked, its node undone away): the node is
	// let go, so its taper follows its connections again from the next build.
	private closeConnector() {
		this.connectorNodeId = null;
		this.controlBadges = [];
		this.crossingRenderer.clear();
		this.roadRenderer.holdTaper(null);
	}

	selectSegment(segmentId: string) {
		this.addSelection([], [segmentId]);
	}

	deselectSegment(segmentId: string) {
		this.selectedSegments.delete(segmentId);
		this.offsetOrigin = null;
		this.selectionRenderer.hideSegment(segmentId);
		this.refreshRevealedNodes();
		this.refreshOffsetHandle();
	}

	clearSelection() {
		this.blockedGrade = false;
		this.laneWarning = '';
		if (this.selectedCrosswalk) this.selectCrosswalk(null);
		this.dropPictures();
		this.highlightedLane = null;
		this.highlightedEdge = null;
		this.selectionRenderer.clear();
		this.sceneManager.invalidate();
		this.selectedNodes.clear();
		this.selectedSegments.clear();
		this.offsetOrigin = null;
		this.refreshRevealedNodes();
		this.currentTaperHandles = [];
		this.taperRenderer.clear();
		this.guideRenderer.clear();
		this.currentOffsetHandle = null;
		this.offsetRenderer?.clear();
	}

	hover(
		node: string | null,
		segment: string | null,
		crossing: string | null,
		handle: HandleRef | null = null
	) {
		if (
			!handle &&
			!this.litHandle &&
			node === this.hoveredNodeId &&
			segment === this.hoveredSegmentId &&
			crossing === this.hoveredCrosswalk
		)
			return false;
		if (handle || this.litHandle) this.lightHandle(handle);
		this.setHoveredNode(node);
		this.setHoveredCrosswalk(crossing);
		this.setHoveredSegment(segment);
		return true;
	}

	setHoveredNode(nodeId: string | null) {
		if (this.hoveredNodeId === nodeId) return;
		this.hoveredNodeId = nodeId;
		this.refreshRevealedNodes();
	}

	setHoveredSegment(segmentId: string | null) {
		if (this.hoveredSegmentId === segmentId) return;
		this.hoveredSegmentId = segmentId;

		const segment =
			segmentId && !this.selectedSegments.has(segmentId)
				? this.graph.segments.get(segmentId)
				: undefined;
		const startNode = segment && this.graph.nodes.get(segment.startNodeId);
		const endNode = segment && this.graph.nodes.get(segment.endNodeId);
		const ends = segment && segmentEnds(this.graph, segment);

		if (segment && startNode && endNode && ends) {
			this.selectionRenderer.showHover(segment, ends.a, ends.b, this.mode === 'bulldoze');
		} else {
			this.selectionRenderer.hideHover();
		}
		this.refreshRevealedNodes();
	}

	private refreshRevealedNodes() {
		const revealed = new SvelteMap<string, NodeTone>();
		const hoverTone: NodeTone = this.mode === 'bulldoze' ? 'danger' : 'hover';
		if (this.hoveredNodeId) {
			revealed.set(this.hoveredNodeId, hoverTone);
		}
		if (this.hoveredSegmentId) {
			const segment = this.graph.segments.get(this.hoveredSegmentId);
			if (segment) {
				revealed.set(segment.startNodeId, hoverTone);
				revealed.set(segment.endNodeId, hoverTone);
			}
		}
		for (const nodeId of this.selectedNodes) {
			revealed.set(nodeId, 'selected');
		}
		for (const segmentId of this.selectedSegments) {
			const segment = this.graph.segments.get(segmentId);
			if (segment) {
				revealed.set(segment.startNodeId, 'selected');
				revealed.set(segment.endNodeId, 'selected');
			}
		}
		this.nodeRenderer.setRevealed(this.graph, revealed);
	}

	refreshOffsetHandle() {
		this.currentOffsetHandle = this.sceneManager ? offsetHandle(this) : null;
		const h = this.currentOffsetHandle;
		if (h) this.offsetRenderer?.show([{ at: h.point, dir: h.normal }], h.height);
		else this.offsetRenderer?.clear();
	}

	offsetHandleAt(worldX: number, worldZ: number) {
		const h = this.currentOffsetHandle;
		const scale = this.sceneManager.worldPerPixel();
		return h && hitsHandle(OFFSET_HANDLE, h.point, h.normal, worldX, worldZ, scale) ? h : null;
	}

	lightHandle(ref: HandleRef | null, state: HandleState = 'hover') {
		this.litHandle = ref && { ref, state };
		const at = (kind: HandleRef['kind']) =>
			ref?.kind === kind && 'index' in ref ? ref.index : null;
		this.selectionRenderer?.lightControl(ref?.kind === 'curve' ? ref.segmentId : null, state);
		this.taperRenderer?.light(at('taper'), state);
		this.offsetRenderer?.light(at('offset'), state);
		this.crossingRenderer?.light(at('crossing'), state);
		this.widthRenderer?.light(at('width'), state);
		this.pictures?.light(at('corner'), state);
	}

	showRefused(ids: Iterable<string>) {
		const blocked = [...ids];
		this.moveWarning = !blocked.length
			? ''
			: blocked.some((id) => {
						const road = this.graph.segments.get(id);
						return road && folded(this.graph, road);
				  })
				? 'Inside edge folds over'
				: 'Roads overlap';
		this.selectionRenderer.showRefused(
			blocked.flatMap((id) => {
				const segment = this.graph.segments.get(id);
				const ends = segment && segmentEnds(this.graph, segment);
				return ends ? [{ segment, from: ends.a, to: ends.b }] : [];
			})
		);
	}

	putBack(selection: SelectionSnapshot) {
		const origin = this.offsetOrigin;
		this.replaceGraph(JSON.parse(this.presentState), true);
		this.offsetOrigin = origin;
		this.restoreSelection(selection);
	}

	restoreSelection(selection: SelectionSnapshot) {
		this.addSelection(selection.nodes, selection.segments);
		if (selection.crosswalk) this.selectCrosswalk(selection.crosswalk);
		if (selection.pictures.length) this.selectPictures(selection.pictures);
	}

	refreshSelectionVisuals() {
		this.sceneManager.invalidate();
		this.refreshOffsetHandle();
		for (const segmentId of this.selectedSegments) {
			const segment = this.graph.segments.get(segmentId);
			if (!segment) continue;

			const startNode = this.graph.nodes.get(segment.startNodeId);
			const endNode = this.graph.nodes.get(segment.endNodeId);
			const ends = segmentEnds(this.graph, segment);
			if (!startNode || !endNode || !ends) continue;

			this.selectionRenderer.showSegment(
				segment,
				ends.a,
				ends.b,
				nodePoint(this.graph, startNode),
				nodePoint(this.graph, endNode),
				this.highlightedLane,
				this.highlightedEdge
			);
		}
	}

	guardGrades(
		selection: SelectionSnapshot = {
			nodes: [...this.selectedNodes],
			segments: [...this.selectedSegments],
			crosswalk: this.selectedCrosswalk,
			pictures: [...this.selectedPictures]
		}
	) {
		const blocked = watchGrades(this.graph);
		const previous = this.roadRenderer.derived!;
		return () => {
			if (!blocked(this.roadRenderer.derived!, previous, drawIndex(this).nearRoad)) return false;
			this.putBack(selection);
			this.blockedGrade = true;
			return true;
		};
	}

	joinNode(nodeId: string) {
		const plan = joinPlan(this.graph, nodeId);
		if (!plan) return;
		const refused = this.guardGrades();
		const merged = join(this.graph, this.roadRenderer.derived, plan);
		this.clearSelection();
		this.selectSegment(merged.id);
		this.rebuildRoads();
		if (refused()) return;
		this.graph.save();
	}

	deleteSelected() {
		if (this.selectedPictures.size) {
			if (this.pickedPictures.every((p) => p.locked)) return;
			for (const id of this.selectedPictures) this.graph.pictures.delete(id);
			this.setHoveredPicture(null);
			this.clearSelection();
			this.savePictures();
			return;
		}
		const refused = this.guardGrades();
		// A mouth zebra, picked but not among the drawn crosswalks, stays.
		const crosswalk = drawnCrosswalks(this.roadRenderer.derived).find(
			(cw) => cw.key === this.selectedCrosswalk
		);
		if (crosswalk) removeCrosswalk(this.graph, crosswalk);
		const nodesToCheck = new SvelteSet<string>();
		const deletedSegments = new SvelteSet<string>();

		for (const segmentId of this.selectedSegments) {
			const segment = this.graph.segments.get(segmentId);
			if (segment) {
				nodesToCheck.add(segment.startNodeId);
				nodesToCheck.add(segment.endNodeId);
			}
			this.graph.deleteSegment(segmentId);
			deletedSegments.add(segmentId);
		}

		for (const nodeId of this.selectedNodes) {
			if (nodesToCheck.has(nodeId)) {
				continue;
			}

			const node = this.graph.nodes.get(nodeId);
			if (node) {
				for (const segmentId of [...node.connectedSegments]) {
					if (deletedSegments.has(segmentId)) continue;

					const segment = this.graph.segments.get(segmentId);
					if (segment) {
						const otherNodeId =
							segment.startNodeId === nodeId ? segment.endNodeId : segment.startNodeId;
						nodesToCheck.add(otherNodeId);
					}
					this.graph.deleteSegment(segmentId);
					deletedSegments.add(segmentId);
				}
				this.graph.deleteNode(nodeId);
				nodesToCheck.delete(nodeId);
			}
		}

		for (const nodeId of nodesToCheck) {
			const node = this.graph.nodes.get(nodeId);
			if (node && node.connectedSegments.length === 0) {
				this.graph.deleteNode(nodeId);
			}
		}

		this.clearSelection();
		this.setHoveredNode(null);
		this.setHoveredSegment(null);
		this.rebuildRoads();
		if (refused()) return;
		this.graph.save();
	}

	private dropStaleConnector() {
		if (this.connectorNodeId && this.graph.nodes.has(this.connectorNodeId)) return;
		this.closeConnector();
		this.connectionRenderer.clear();
		if (this.mode === 'connector') this.mode = 'select';
	}

	replaceGraph(data: GraphData, keepDrawing = false) {
		this.clearSelection();
		this.setHoveredNode(null);
		this.setHoveredSegment(null);
		if (!keepDrawing) this.roadRenderer.clear();
		this.graph.fromJSON(data);
		this.refreshPictures();
		this.dropStaleConnector();
		this.unfolding = null;
		if (!keepDrawing && this.graph.segments.size > LARGE) {
			this.unfolding = new Unfolding(this.graph);
			this.unfold();
		} else this.rebuildRoads();
	}

	// Draw the streets nearest the view first, then the rest a frame at a time.
	private unfold = () => {
		if (!this.unfolding) return;
		const { targetX: x, targetZ: y } = this.sceneManager.getCameraState();
		if (this.unfolding.next({ x, y })) requestAnimationFrame(this.unfold);
		else this.unfolding = null;
		this.rebuildRoads();
	};

	dispose() {
		if (this.modeHandlers?.cleanup) {
			this.modeHandlers.cleanup();
		}
		if (this.boundKeyDown) {
			window.removeEventListener('keydown', this.boundKeyDown);
			window.removeEventListener('keyup', this.handleKeyUp);
		}
		this.unfolding = null;
		window.removeEventListener('beforeunload', this.warnUnsaved);
		if (this.boundMouseUp) window.removeEventListener('mouseup', this.boundMouseUp);
		if (this.boundHistoryKeyDown) {
			window.removeEventListener('keydown', this.boundHistoryKeyDown);
		}
		if (this.boundClipboardKeyDown) {
			window.removeEventListener('keydown', this.boundClipboardKeyDown);
			clearTimeout(this.pasting);
			window.removeEventListener('copy', this.handleCopy);
			window.removeEventListener('cut', this.handleCopy);
			window.removeEventListener('paste', this.handlePaste);
			window.removeEventListener('dragover', this.handleDragOver);
			window.removeEventListener('drop', this.handleDrop);
		}
		this.nodeRenderer?.dispose();
		this.selectionRenderer?.dispose();
		this.taperRenderer?.dispose();
		this.guideRenderer?.dispose();
		this.offsetRenderer?.dispose();
		this.crossingRenderer?.dispose();
		this.connectionRenderer?.dispose();
		this.pictures?.destroy();
		this.roadRenderer?.destroy();
		this.sceneManager?.dispose();
	}
}

export function setEditorContext() {
	const editor = new Editor();
	setContext(EDITOR_CONTEXT_KEY, editor);
	return editor;
}

export function getEditorContext(): Editor {
	return getContext(EDITOR_CONTEXT_KEY);
}
