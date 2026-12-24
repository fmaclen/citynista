import type { ModeHandlers } from './types';
import type { Editor, HandleRef } from '../editor.svelte';
import { beginOffsetDrag, dragOffset, type OffsetDrag } from './offset';
import { dragSetback, setbackHandleAt, type SetbackHandle } from './setback';
import { segmentEnds, controlFrame, toFrame } from '../core/attach';
import { closestOnRoad, crosswalkAt, sidewalkAt, widestAt } from '../core/road-line';
import { setControlPoint, type Segment, type Node } from '../core/graph';

import { HOVER_COLOR } from '../rendering/editor-palette';
import { laneLayout } from '../core/lane-template';
import { directionFrom, drawIndex, endpointAt, nodeLanes, pickAt, roadPoint } from './picking';
import { createMarquee } from './marquee';
import { openConnector } from './connector';
import { dragCrosswalk, dragWidth, grabCrosswalk, grabWidth, widthHandleAt } from './crosswalk';
import { CLEARANCE, nodeHeight } from '../core/elevation';
import { hasLowClearance, watchCrossings, watchGrades } from '../core/crossings';
import { CORNER_PX, measureRoads, type Measure } from '../core/measure';
import { bearing, cornersOf, heightOf, pictureAt, pullCorner, turn } from '../core/pictures';
import type { PictureData } from '../core/types';
import { editPictures } from '../pictures';
import { pictureCursor, pictureHandleAt } from './picture-handles';
import { createRuler } from './ruler';
import { mix } from '../road-model/geometry';

const STRAIGHT_SNAP_PX = 14;
const CLICK_PX = 4;
const TURN_STEP = 15;
const MARQUEE_COLOR = HOVER_COLOR;

type DragTarget =
	| { type: 'nodes' }
	| { type: 'controlPoint'; segmentId: string }
	| { type: 'segments'; segmentIds: string[] }
	| ({ type: 'crosswalk' } & ReturnType<typeof grabCrosswalk>)
	| ({ type: 'width' } & ReturnType<typeof grabWidth>)
	| { type: 'pictures' }
	| { type: 'corner'; picture: PictureData; corner: number }
	// `from` is how far round the pointer took hold, less the picture's own angle.
	| { type: 'turn'; picture: PictureData; corner: number; from: number }
	| null;

const ofPicture = ({ type }: NonNullable<DragTarget>) =>
	type === 'pictures' || type === 'corner' || type === 'turn';

export function setupSelectMode(editor: Editor): ModeHandlers {
	let isDragging = false;
	let dragTarget: DragTarget = null;
	let dragStartX = 0;
	let dragStartZ = 0;
	let dragHeight = 0;
	// Defer deselection until release so Shift-drag can still smooth a selected node.
	let pendingShiftToggle: string | null = null;
	let taperDrag: SetbackHandle | null = null;
	let offsetDrag: OffsetDrag | null = null;
	let dragDistance = 0;
	// A picture lies under everything else, so a press on one can still begin a
	// marquee. It is picked once the press ends where it began.
	let pressed: { id: string; x: number; y: number } | null = null;
	let onto: Node | null = null;
	let destinations: ReturnType<typeof drawIndex> | undefined;
	const selection = () => ({
		nodes: [...editor.selectedNodes],
		segments: [...editor.selectedSegments],
		crosswalk: editor.selectedCrosswalk,
		pictures: [...editor.selectedPictures]
	});
	let found = selection();
	let check: ReturnType<typeof watchCrossings> | null = null;
	const watch = (roads: Iterable<string>) => {
		check = watchCrossings(editor.graph, roads, () => editor.roadRenderer.derived!);
	};
	const refused = () =>
		check?.(onto ? [...editor.selectedNodes, onto.id] : undefined) ?? new Set<string>();
	const refusedAtEnd = () => {
		flushApply();
		const held = refused().size > 0;
		check = null;
		editor.showRefused([]);
		if (!taperDrag) return held;
		// Either handle can change the height where a ramp crosses another road.
		const node = editor.graph.nodes.get(taperDrag.nodeId)!;
		const ramps = node.connectedSegments
			.filter((id) => editor.roadRenderer.derived?.roadsById.get(id)?.sloped)
			.map((id) => editor.graph.segments.get(id)!);
		clearanceWarning = ramps.length > 0 && hasLowClearance(editor.graph, ramps, true);
		return held || clearanceWarning;
	};

	const marquee = createMarquee(editor, MARQUEE_COLOR, 0.4);
	const ruler = createRuler(editor);
	// Control points expressed in their segment's local frame at drag start,
	// so curves scale and rotate proportionally with their moving endpoints.
	const controlFrames = new Map<string, { u: number; v: number }>();

	const lone = () => editor.selectedNodes.size === 1;
	const holdOn = (node: Node, x: number, z: number) => {
		const join = node.joined;
		const road = join && 'road' in join && editor.graph.segments.get(join.road);
		if (join && 'crosswalk' in join) {
			const p = crosswalkAt(
				editor.graph,
				editor.roadRenderer.derived,
				editor.graph.nodes.get(join.crosswalk)
			);
			return p && { ...p[join.side], join };
		}
		if (!join || !road) return null;
		const held = { ...join, t: closestOnRoad(editor.graph, road, x, z).t };
		const p = sidewalkAt(
			editor.graph,
			editor.roadRenderer.derived,
			held,
			widestAt(editor.graph, node)
		);
		return p && { ...p, join: held };
	};
	const dragged = (id: string) =>
		editor.selectedNodes.has(id) && (lone() || !editor.graph.nodes.get(id)?.joined);

	const captureControlFrames = () => {
		controlFrames.clear();
		for (const segment of editor.graph.segments.values()) {
			if (!dragged(segment.startNodeId) && !dragged(segment.endNodeId)) continue;
			const frame = controlFrame(editor.graph, segment);
			if (frame) controlFrames.set(segment.id, frame);
		}
	};

	const restoreControlFrames = () => {
		for (const [segmentId, frame] of controlFrames) {
			const segment = editor.graph.segments.get(segmentId);
			if (segment) toFrame(editor.graph, segment, frame);
		}
	};

	const worldPerPixel = () => editor.sceneManager.worldPerPixel();

	// A control can sit entirely off the asphalt. Intersect the pointer with
	// the handle's plane, independent of the road (or ground) behind it.
	const handleAt = (event: MouseEvent): { ref: HandleRef; height: number } | null => {
		const pointer = (height: number) =>
			editor.sceneManager.screenToWorld(event.clientX, event.clientY, height);
		const taper = editor.selectedNodes.size === 1 && setbackHandleAt(editor, pointer);
		if (taper) return { ref: { kind: 'taper', index: taper.index }, height: taper.height };
		const offset = editor.currentOffsetHandle;
		if (offset) {
			const { x, z } = pointer(offset.height);
			if (editor.offsetHandleAt(x, z))
				return { ref: { kind: 'offset', index: 0 }, height: offset.height };
		}
		if (editor.selectedCrosswalk) {
			const width = widthHandleAt(editor, pointer);
			if (width) return { ref: { kind: 'width', index: width.index }, height: width.height };
		}
		const onPicture = pictureHandleAt(editor, event);
		if (onPicture) return { ref: onPicture, height: 0 };
		const hit = editor.selectionRenderer.controlAt(pointer, worldPerPixel());
		return hit ? { ref: { kind: 'curve', segmentId: hit.id }, height: hit.height } : null;
	};

	const moveControlPoint = (segmentId: string, dx: number, dz: number, factor: number) => {
		const segment = editor.graph.segments.get(segmentId);
		if (!segment) return;

		const ends = segmentEnds(editor.graph, segment);
		if (!ends) return;

		const cx = segment.controlX ?? (ends.a.x + ends.b.x) / 2;
		const cy = segment.controlY ?? (ends.a.y + ends.b.y) / 2;
		setControlPoint(segment, cx + dx * factor, cy + dz * factor);
	};

	const approachDirectionsAt = (segment: Segment, node: Node) => {
		const directions: { x: number; y: number }[] = [];

		for (const segmentId of node.connectedSegments) {
			if (segmentId === segment.id) continue;
			const adjacent = editor.graph.segments.get(segmentId);
			const out = adjacent && directionFrom(editor, adjacent, node.id);
			if (out) directions.push({ x: -out.x, y: -out.y });
		}

		return directions;
	};

	const snapControlPoint = (segmentId: string, worldX: number, worldZ: number) => {
		const segment = editor.graph.segments.get(segmentId);
		if (!segment) return;

		const startNode = editor.graph.nodes.get(segment.startNodeId);
		const endNode = editor.graph.nodes.get(segment.endNodeId);
		const ends = segmentEnds(editor.graph, segment);
		if (!startNode || !endNode || !ends) return;
		const start = ends.a;
		const end = ends.b;

		const chordX = end.x - start.x;
		const chordY = end.y - start.y;
		const chordLength = Math.hypot(chordX, chordY);
		if (chordLength < 0.0001) return;

		const t = Math.max(
			0,
			Math.min(
				1,
				((worldX - start.x) * chordX + (worldZ - start.y) * chordY) / (chordLength * chordLength)
			)
		);
		const nearestX = start.x + chordX * t;
		const nearestY = start.y + chordY * t;
		if (Math.hypot(worldX - nearestX, worldZ - nearestY) < STRAIGHT_SNAP_PX * worldPerPixel()) {
			setControlPoint(segment);
			return;
		}

		const fromStarts = approachDirectionsAt(segment, startNode);
		const fromEnds = approachDirectionsAt(segment, endNode);
		const reach = chordLength * 5;
		const candidates: { x: number; y: number }[] = [];

		for (const fromStart of fromStarts) {
			for (const fromEnd of fromEnds) {
				const denominator = fromStart.x * fromEnd.y - fromStart.y * fromEnd.x;
				if (Math.abs(denominator) <= 0.0001) continue;
				const a = (chordX * fromEnd.y - chordY * fromEnd.x) / denominator;
				const b = (chordX * fromStart.y - chordY * fromStart.x) / denominator;
				if (a > 0.01 && b > 0.01 && a < reach && b < reach) {
					candidates.push({
						x: start.x + fromStart.x * a,
						y: start.y + fromStart.y * a
					});
				}
			}
		}
		for (const [origin, directions] of [
			[start, fromStarts],
			[end, fromEnds]
		] as const) {
			for (const direction of directions) {
				const along = Math.max(
					0,
					Math.min(reach, (worldX - origin.x) * direction.x + (worldZ - origin.y) * direction.y)
				);
				candidates.push({ x: origin.x + direction.x * along, y: origin.y + direction.y * along });
			}
		}

		if (candidates.length > 0) {
			let best = candidates[0];
			let bestDistance = Infinity;
			for (const candidate of candidates) {
				const distance = Math.hypot(worldX - candidate.x, worldZ - candidate.y);
				if (distance < bestDistance) {
					bestDistance = distance;
					best = candidate;
				}
			}
			setControlPoint(segment, best.x, best.y);
			return;
		}

		const perpX = -chordY / chordLength;
		const perpY = chordX / chordLength;
		const midX = (start.x + end.x) / 2;
		const midY = (start.y + end.y) / 2;
		const offset = (worldX - midX) * perpX + (worldZ - midY) * perpY;
		setControlPoint(segment, midX + perpX * offset, midY + perpY * offset);
	};

	const snapNodeStraight = (node: Node): boolean => {
		const ends: { segment: Segment; far: Node }[] = [];
		for (const segmentId of node.connectedSegments) {
			const segment = editor.graph.segments.get(segmentId);
			if (!segment) continue;
			const farId = segment.startNodeId === node.id ? segment.endNodeId : segment.startNodeId;
			const far = editor.graph.nodes.get(farId);
			if (!far) continue;
			ends.push({ segment, far });
		}
		if (ends.length < 2) return false;

		const threshold = STRAIGHT_SNAP_PX * worldPerPixel();
		let best: { x: number; y: number; pair: [Segment, Segment] } | null = null;
		let bestDistance = threshold;
		for (let i = 0; i < ends.length; i++) {
			for (let j = i + 1; j < ends.length; j++) {
				const ax = ends[i].far.x;
				const ay = ends[i].far.y;
				const dx = ends[j].far.x - ax;
				const dy = ends[j].far.y - ay;
				const lengthSq = dx * dx + dy * dy;
				if (lengthSq < 0.0001) continue;

				const t = ((node.x - ax) * dx + (node.y - ay) * dy) / lengthSq;
				if (t < 0.05 || t > 0.95) continue;
				const px = ax + dx * t;
				const py = ay + dy * t;
				const distance = Math.hypot(node.x - px, node.y - py);
				if (distance < bestDistance) {
					bestDistance = distance;
					best = { x: px, y: py, pair: [ends[i].segment, ends[j].segment] };
				}
			}
		}
		if (!best) return false;

		node.x = best.x;
		node.y = best.y;
		for (const segment of best.pair) {
			setControlPoint(segment);
			controlFrames.delete(segment.id);
		}
		return true;
	};

	const snapEndNodeToContinuation = (node: Node): boolean => {
		if (node.connectedSegments.length !== 1) return false;
		const segment = editor.graph.segments.get(node.connectedSegments[0]);
		if (!segment) return false;
		const farId = segment.startNodeId === node.id ? segment.endNodeId : segment.startNodeId;
		const far = editor.graph.nodes.get(farId);
		if (!far) return false;

		const threshold = STRAIGHT_SNAP_PX * worldPerPixel();
		let best: { x: number; y: number } | null = null;
		let bestDistance = threshold;
		for (const direction of approachDirectionsAt(segment, far)) {
			const along = (node.x - far.x) * direction.x + (node.y - far.y) * direction.y;
			if (along < 1) continue;
			const candidate = { x: far.x + direction.x * along, y: far.y + direction.y * along };
			const distance = Math.hypot(node.x - candidate.x, node.y - candidate.y);
			if (distance < bestDistance) {
				bestDistance = distance;
				best = candidate;
			}
		}
		if (!best) return false;

		node.x = best.x;
		node.y = best.y;
		setControlPoint(segment);
		controlFrames.delete(segment.id);
		return true;
	};

	const smoothTangentThrough = (node: Node) => {
		if (node.connectedSegments.length !== 2) return;

		const ends: { segment: Segment; far: Node }[] = [];
		for (const segmentId of node.connectedSegments) {
			const segment = editor.graph.segments.get(segmentId);
			if (!segment) return;
			const farId = segment.startNodeId === node.id ? segment.endNodeId : segment.startNodeId;
			const far = editor.graph.nodes.get(farId);
			if (!far) return;
			ends.push({ segment, far });
		}

		const dirX = ends[1].far.x - ends[0].far.x;
		const dirY = ends[1].far.y - ends[0].far.y;
		const length = Math.hypot(dirX, dirY);
		if (length < 0.0001) return;

		for (const [index, { segment, far }] of ends.entries()) {
			const sign = index === 0 ? -1 : 1;
			const chord = Math.hypot(far.x - node.x, far.y - node.y);
			const reach = chord * 0.35;
			setControlPoint(
				segment,
				node.x + (dirX / length) * sign * reach,
				node.y + (dirY / length) * sign * reach
			);
		}
	};

	// The rebuild first: it stores where joined path ends show, which the
	// selection band follows. scripts/measure-drag.ts finds a drag's rebuild
	// in its profile by this name.
	const applyChanges = () => {
		editor.rebuildRoads();
		editor.refreshSelectionVisuals();
		if (check) editor.showRefused(refused());
		editor.readout = reshaped();
	};

	const reshaped = (): Measure[] => {
		if (editor.measuring) return editor.readout;
		if (dragTarget?.type === 'corner') {
			const [, b, c, d] = cornersOf(dragTarget.picture);
			return [
				{ kind: 'length', value: dragTarget.picture.width, ...mix(c, d, 0.5) },
				{ kind: 'length', value: heightOf(dragTarget.picture), ...mix(b, c, 0.5) }
			];
		}
		if (dragTarget?.type === 'turn') {
			const { x, y, angle = 0 } = dragTarget.picture;
			return [{ kind: 'angle', value: angle, x, y }];
		}
		if (offsetDrag && editor.currentOffsetHandle) {
			const value = Math.abs(offsetDrag.by);
			return [{ kind: 'offset' as const, value, ...editor.currentOffsetHandle.point }];
		}
		const roads =
			dragTarget?.type === 'controlPoint'
				? [dragTarget.segmentId]
				: dragTarget?.type === 'nodes' && lone()
					? (editor.graph.nodes.get([...editor.selectedNodes][0])?.connectedSegments ?? [])
					: [];
		return measureRoads(
			editor.graph,
			roads.flatMap((id) => editor.graph.segments.get(id) ?? []),
			CORNER_PX * worldPerPixel()
		);
	};

	// Coalesce pointer moves into one rebuild per frame.
	const scene = editor.sceneManager;
	const scheduleApply = () => {
		scene.nextFrame = applyChanges;
	};
	const flushApply = () => {
		if (scene.nextFrame !== applyChanges) return;
		scene.nextFrame = null;
		applyChanges();
	};

	const onMouseDown = (event: MouseEvent) => {
		if (event.button !== 0) return;
		if (event.altKey) return;
		if (editor.measuring) {
			ruler.press(event);
			// Leave the keyboard with the box that asks for the length.
			event.preventDefault();
			return;
		}

		const handle = handleAt(event);
		const worldPos = handle
			? {
					...editor.sceneManager.screenToWorld(event.clientX, event.clientY, handle.height),
					height: handle.height
				}
			: roadPoint(editor, event);
		dragStartX = worldPos.x;
		dragHeight = worldPos.height;
		dragStartZ = worldPos.z;
		found = selection();
		clearanceWarning = false;

		editor.setHoveredSegment(null);
		const active = handle?.ref ?? null;
		editor.lightHandle(active, 'active');

		if (active?.kind === 'taper') {
			taperDrag = editor.currentTaperHandles[active.index];
			watch(editor.graph.nodes.get(taperDrag.nodeId)!.connectedSegments);
			return;
		}

		if (active?.kind === 'offset') {
			const offset = editor.currentOffsetHandle!;
			const drag = beginOffsetDrag(editor, offset, worldPos.x, worldPos.z);
			offsetDrag = drag;
			if (drag)
				watch([
					drag.segmentId,
					...drag.ends.flatMap((end) =>
						end.free ? (editor.graph.nodes.get(end.nodeId)?.connectedSegments ?? []) : []
					)
				]);
			return;
		}

		if (active?.kind === 'width') {
			isDragging = true;
			dragTarget = { type: 'width', ...grabWidth(editor, active.index, worldPos.x, worldPos.z) };
			watch(movedRoads(dragTarget));
			return;
		}

		if (active?.kind === 'curve') {
			isDragging = true;
			dragTarget = { type: 'controlPoint', segmentId: active.segmentId };
			watch(movedRoads(dragTarget));
			return;
		}

		if (active?.kind === 'corner' || active?.kind === 'turn') {
			const picture = editor.heldPicture()!;
			isDragging = true;
			dragTarget = {
				type: active.kind,
				picture,
				corner: active.index,
				from: bearing(picture, at(event)) - (picture.angle ?? 0)
			};
			editor.readout = reshaped();
			return;
		}

		const {
			node,
			crosswalk,
			segment: pickedSegment
		} = pickAt(editor, worldPos.x, worldPos.z, worldPos.height);
		if (node) {
			if (event.shiftKey && !node.crosswalk) {
				if (editor.selectedNodes.has(node.id)) {
					pendingShiftToggle = node.id;
				} else {
					editor.selectNode(node.id);
				}
			} else if (!editor.selectedNodes.has(node.id)) {
				editor.clearSelection();
				editor.selectNode(node.id);
			}
			isDragging = true;
			dragDistance = 0;
			dragTarget = { type: 'nodes' };
			captureControlFrames();
			watch(movedRoads(dragTarget));
			return;
		}

		if (crosswalk) {
			editor.selectCrosswalk(crosswalk.key);
			isDragging = true;
			dragTarget = {
				type: 'crosswalk',
				...grabCrosswalk(editor, crosswalk, worldPos.x, worldPos.z)
			};
			watch(movedRoads(dragTarget));
			return;
		}

		const segment = pickedSegment;
		if (segment) {
			if (event.shiftKey) {
				if (editor.selectedSegments.has(segment.id)) {
					editor.deselectSegment(segment.id);
					return;
				}
				editor.selectSegment(segment.id);
			} else if (!editor.selectedSegments.has(segment.id)) {
				editor.clearSelection();
				editor.selectSegment(segment.id);
			}
			isDragging = true;
			dragTarget = { type: 'segments', segmentIds: [...editor.selectedSegments] };
			watch(movedRoads(dragTarget));
			return;
		}

		const picture = pictureAt(editor.graph.pictures.values(), at(event));
		if (picture && editor.selectedPictures.has(picture.id) && !event.shiftKey) {
			isDragging = true;
			dragTarget = { type: 'pictures' };
			return;
		}
		pressed = picture && { id: picture.id, x: event.clientX, y: event.clientY };
		if (!event.shiftKey) {
			editor.clearSelection();
		}
		marquee.begin(event.clientX, event.clientY);
	};

	const at = (event: MouseEvent) => editor.pointed(event);

	// Shape the pointer by what a press would do to the selected picture.
	const point = (handle: HandleRef | null, over: PictureData | null = null) =>
		scene.setCursor(
			pictureCursor(editor, handle) ??
				(!handle && over && editor.selectedPictures.has(over.id) ? 'move' : undefined)
		);

	const clicked = (event: MouseEvent) =>
		pressed && Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) < CLICK_PX;

	const onMouseMove = (event: MouseEvent) => {
		if (editor.measuring) {
			return ruler.move(event);
		}
		const worldPos =
			isDragging || offsetDrag || taperDrag
				? {
						...editor.sceneManager.screenToWorld(event.clientX, event.clientY, dragHeight),
						height: dragHeight
					}
				: roadPoint(editor, event);

		if (taperDrag) {
			dragSetback(editor, taperDrag, worldPos.x, worldPos.z, event.shiftKey);
			scheduleApply();
			return;
		}

		if (offsetDrag) {
			if (dragOffset(editor, offsetDrag, worldPos.x, worldPos.z, event.shiftKey)) scheduleApply();
			return;
		}

		if (marquee.active) {
			marquee.update(event.clientX, event.clientY);
			return;
		}

		if (!isDragging || !dragTarget) {
			const { node, crosswalk, segment } = pickAt(editor, worldPos.x, worldPos.z, worldPos.height);
			const handle = handleAt(event)?.ref ?? null;
			const over = !node && !crosswalk && !segment && !handle;
			const picture = over ? pictureAt(editor.graph.pictures.values(), at(event)) : null;
			const changed = editor.setHoveredPicture(picture?.id ?? null);
			point(handle, picture);
			// Keep the focus on selected nodes until the next click.
			return (
				editor.hover(
					node?.id ?? null,
					editor.selectedNodes.size ? null : (segment?.id ?? null),
					crosswalk?.key ?? null,
					handle
				) || changed
			);
		}

		const dx = worldPos.x - dragStartX;
		const dz = worldPos.z - dragStartZ;

		dragDistance += Math.hypot(dx, dz);
		if (dragTarget.type === 'nodes') {
			if (dragDistance > 1) pendingShiftToggle = null;

			const { x, z } = worldPos;
			for (const nodeId of editor.selectedNodes) {
				const node = editor.graph.nodes.get(nodeId);
				if (node?.crosswalk) continue;
				const lanes = node && lone() ? nodeLanes(editor, node) : [];
				if (node && laneLayout(lanes).primary === 'pedestrian') {
					const { node: destination, foot } = endpointAt(
						editor,
						{ x, y: z },
						lanes,
						nodeHeight(editor.graph, node),
						widestAt(editor.graph, node),
						node,
						(destinations ??= drawIndex(editor))
					);
					onto = destination;
					const freed = onto || foot || event.metaKey || event.ctrlKey;
					const held = freed ? null : holdOn(node, x, z);
					const to = onto ?? foot ?? held ?? { x, y: z };
					editor.graph.anchors.set(node, { joined: onto ? onto.joined : (foot ?? held)?.join });
					[node.x, node.y] = [to.x, to.y];
				} else if (node && dragged(nodeId)) {
					node.x += dx;
					node.y += dz;
				}
			}
			restoreControlFrames();
			if (event.shiftKey && editor.selectedNodes.size === 1) {
				const nodeId = [...editor.selectedNodes][0];
				const node = editor.graph.nodes.get(nodeId);
				if (node && !snapNodeStraight(node) && !snapEndNodeToContinuation(node)) {
					smoothTangentThrough(node);
				}
			}
			scheduleApply();
			editor.refreshTaperHandles();
		} else if (dragTarget.type === 'pictures') {
			editPictures(
				editor,
				(p) => {
					p.x += dx;
					p.y += dz;
				},
				true
			);
		} else if (dragTarget.type === 'corner') {
			pullCorner(dragTarget.picture, dragTarget.corner, at(event));
			editor.refreshPictures();
			editor.readout = reshaped();
		} else if (dragTarget.type === 'turn') {
			const { picture, corner, from } = dragTarget;
			turn(picture, bearing(picture, at(event)) - from, event.shiftKey ? TURN_STEP : undefined);
			editor.refreshPictures();
			editor.readout = reshaped();
			point({ kind: 'turn', index: corner });
		} else if (dragTarget.type === 'crosswalk') {
			dragCrosswalk(editor, dragTarget, worldPos.x, worldPos.z);
			scheduleApply();
		} else if (dragTarget.type === 'width') {
			dragWidth(editor, dragTarget, worldPos.x, worldPos.z);
			scheduleApply();
		} else if (dragTarget.type === 'controlPoint') {
			if (event.shiftKey) {
				snapControlPoint(dragTarget.segmentId, worldPos.x, worldPos.z);
			} else {
				moveControlPoint(dragTarget.segmentId, dx, dz, 1);
			}
			scheduleApply();
		} else if (dragTarget.type === 'segments') {
			const movedNodes = new Set<string>();
			for (const segmentId of dragTarget.segmentIds) {
				const segment = editor.graph.segments.get(segmentId);
				if (!segment) continue;

				for (const nodeId of [segment.startNodeId, segment.endNodeId]) {
					if (movedNodes.has(nodeId)) continue;
					movedNodes.add(nodeId);

					const node = editor.graph.nodes.get(nodeId);
					if (node && !node.joined) {
						node.x += dx;
						node.y += dz;
					}
				}
				if (segment.hasControlPoint) {
					moveControlPoint(segment.id, dx, dz, 1);
				}
			}
			scheduleApply();
		}

		dragStartX = worldPos.x;
		dragStartZ = worldPos.z;
	};

	const release = (event: MouseEvent) => {
		if (offsetDrag) {
			const { origin, by } = offsetDrag;
			if (settle() && by !== 0) editor.offsetOrigin = { width: origin.width, by: origin.by + by };
			letGo();
			return;
		}

		if (marquee.active) {
			marquee.update(event.clientX, event.clientY);
			const contents = marquee.contents();
			marquee.end();
			const picture = clicked(event) ? pressed : null;
			pressed = null;
			if (!picture) editor.addSelection(contents.nodeIds, contents.segmentIds);
			else if (editor.selectedPictures.has(picture.id)) editor.deselectPicture(picture.id);
			// Shift adds to what is selected, and roads and pictures do not mix.
			else if (!editor.selectedNodes.size && !editor.selectedSegments.size)
				editor.selectPictures([picture.id]);
			return;
		}

		if (pendingShiftToggle !== null) {
			editor.deselectNode(pendingShiftToggle);
			pendingShiftToggle = null;
		}

		if (dragTarget && ofPicture(dragTarget)) editor.savePictures();
		else if (isDragging || taperDrag) settle(onto);
		letGo();
	};

	const letGo = () => {
		isDragging = false;
		dragTarget = null;
		taperDrag = null;
		if (offsetDrag) editor.selectionRenderer.showOffsetOutline(offsetDrag.segmentId, null);
		offsetDrag = null;
		pendingShiftToggle = null;
		dragDistance = 0;
		editor.readout = [];
		onto = null;
		destinations = undefined;
		controlFrames.clear();
	};

	const moving = () => isDragging || taperDrag !== null || offsetDrag !== null;
	const hasSelection = () =>
		editor.selectedNodes.size ||
		editor.selectedSegments.size ||
		editor.selectedCrosswalk ||
		editor.selectedPictures.size;

	const cancel = () => {
		if (marquee.active) {
			marquee.end();
			if (!hasSelection()) editor.restoreSelection(found);
			return true;
		}
		if (!moving()) return false;
		if (scene.nextFrame === applyChanges) scene.nextFrame = null;
		check = null;
		editor.showRefused([]);
		editor.putBack(selection());
		editor.lightHandle(null);
		letGo();
		return true;
	};

	const settle = (to: Node | null = null) => {
		if (refusedAtEnd()) {
			editor.putBack(found);
			return false;
		}
		if (to) {
			const refused = editor.guardGrades(found);
			weld(to);
			if (refused()) return false;
		}
		editor.graph.save();
		return true;
	};

	const weld = (to: Node) => {
		const from = [...editor.selectedNodes][0];
		for (const id of [...(editor.graph.nodes.get(from)?.connectedSegments ?? [])]) {
			const s = editor.graph.segments.get(id);
			if (s?.startNodeId === to.id || s?.endNodeId === to.id) editor.graph.deleteSegment(id);
			else editor.graph.reattach(id, from, to.id);
		}
		editor.graph.deleteNode(from);
		editor.clearSelection();
		editor.selectNode(to.id);
		editor.rebuildRoads();
	};

	const movedRoads = (target: NonNullable<DragTarget>) => {
		if (target.type === 'crosswalk' || target.type === 'width')
			return editor.graph.anchors.on(target.key).flatMap((end) => end.connectedSegments);
		if (target.type === 'controlPoint') return [target.segmentId];
		const nodes =
			target.type === 'nodes'
				? [...editor.selectedNodes]
				: target.type !== 'segments'
					? []
					: target.segmentIds.flatMap((id) => {
							const segment = editor.graph.segments.get(id);
							return segment ? [segment.startNodeId, segment.endNodeId] : [];
						});
		return new Set(nodes.flatMap((id) => editor.graph.nodes.get(id)?.connectedSegments ?? []));
	};

	const onMouseUp = (event: MouseEvent) => {
		if (editor.measuring) return ruler.release(event);
		release(event);
		const worldPos = roadPoint(editor, event);
		const handle = handleAt(event)?.ref ?? null;
		const { node, crosswalk, segment } = pickAt(editor, worldPos.x, worldPos.z, worldPos.height);
		editor.lightHandle(handle);
		editor.setHoveredCrosswalk(crosswalk?.key ?? null);
		const clear = !node && !crosswalk && !segment;
		point(handle, clear ? pictureAt(editor.graph.pictures.values(), at(event)) : null);
	};

	const onDoubleClick = (event: MouseEvent) => {
		if (event.button !== 0) return;
		const worldPos = roadPoint(editor, event);
		const { node, crosswalk, segment } = pickAt(editor, worldPos.x, worldPos.z, worldPos.height);
		if (crosswalk) openConnector(editor, crosswalk.node);
		else if (node && (node.crosswalk || node.connectedSegments.length >= 2)) {
			openConnector(editor, node.id);
		} else if (node && node.connectedSegments.length === 1) {
			editor.continueFromNode(node.id);
		} else if (!node && !segment) {
			const picture = pictureAt(editor.graph.pictures.values(), at(event), true);
			if (picture) editor.selectPictures([picture.id]);
		}
	};

	// Shift also changes the preview while the pointer stands still.
	const offsetModifier = (event: KeyboardEvent) => {
		if (!offsetDrag || event.key !== 'Shift' || event.repeat) return;
		const { x, y } = offsetDrag.pointer;
		if (dragOffset(editor, offsetDrag, x, y, event.shiftKey)) scheduleApply();
	};

	const onKeyDown = (event: KeyboardEvent) => {
		offsetModifier(event);
		if (event.key === 'Delete' || event.key === 'Backspace') {
			if (hasSelection()) {
				event.preventDefault();
				cancel();
				editor.deleteSelected();
			}
		} else if (event.key === 'Escape' && !event.repeat) {
			// Held down, it does no more than its first press did.
			if (editor.measuring) editor.stopMeasuring();
			else if (!cancel()) editor.clearSelection();
		}
		if (editor.readout.length) editor.readout = reshaped();
	};

	let clearanceWarning = false;
	const adjustElevation = (delta: number) => {
		if (moving() || marquee.active) return;
		const nodes = editor.elevationNodes;
		const heights = nodes.map((n) => n.height);
		if (!nodes.length || (delta < 0 && !heights.some((h) => h > 0))) return;
		const blocked = watchGrades(editor.graph);
		for (const node of nodes) node.height = Math.max(0, node.height + delta);
		clearanceWarning = blocked(editor.roadRenderer.derived!, undefined, drawIndex(editor).nearRoad);
		if (clearanceWarning) {
			nodes.forEach((node, i) => (node.height = heights[i]));
			return;
		}
		editor.setHoveredSegment(null);
		editor.rebuildRoads();
		editor.refreshSelectionVisuals();
		editor.graph.save();
	};

	const hints = () => {
		if (clearanceWarning && hasSelection())
			return [{ keys: [], warning: true, label: `Leave ${CLEARANCE} m between roads` }];
		if (editor.moveWarning) return [{ keys: [], warning: true, label: editor.moveWarning }];
		if (editor.measuring)
			return editor.measuring.length < 2
				? [{ keys: ['Click'], label: editor.measuring.length ? 'The other end' : 'One end' }]
				: [{ keys: ['Drag'], label: 'Adjust an end' }];
		const shift = (label: string) => [{ keys: ['Shift'], label }];
		if (dragTarget?.type === 'turn') return shift(`Snap to ${TURN_STEP}°`);
		if (editor.pickedPictures.some((p) => p.locked))
			return [{ keys: ['Double-click'], label: 'Select it again while it is locked' }];
		if (editor.selectedPictures.size)
			return dragTarget
				? []
				: [
						...(editor.heldPicture() ? [{ keys: ['Drag outside a corner'], label: 'Rotate' }] : []),
						{ keys: ['Shift-click'], label: 'Add to the selection' }
					];
		if (taperDrag) return shift('Set back every road');
		if (offsetDrag) return shift('Snap to lanes and edges');
		if (dragTarget && dragDistance > 0) {
			if (dragTarget.type === 'controlPoint')
				return editor.graph.segments.has(dragTarget.segmentId) ? shift('Snap the curve') : [];
			const [id] = editor.selectedNodes;
			const node = dragTarget.type === 'nodes' && lone() ? editor.graph.nodes.get(id) : null;
			const [road, more] = (node?.connectedSegments ?? []).map((s) => editor.graph.segments.get(s));
			const far =
				road && editor.graph.nodes.get(road.startNodeId === id ? road.endNodeId : road.startNodeId);
			return more || (far && approachDirectionsAt(road, far).length) ? shift('Snap into line') : [];
		}
		const ring = (id: string) => editor.graph.nodes.get(id)?.crosswalk;
		if (editor.selectedSegments.size || [...editor.selectedNodes].some((id) => !ring(id)))
			return [{ keys: ['Shift-click'], label: 'Add to the selection' }, ...editor.heightHint];
		return editor.cameraMoved || editor.pressedOnCanvas
			? []
			: [{ keys: ['Alt-drag', 'Space-drag'], label: 'Move the camera' }];
	};

	const cleanup = () => {
		if (moving()) settle(onto);
		letGo();
		scene.setCursor();
		editor.stopMeasuring();
		editor.setHoveredPicture(null);
		editor.setHoveredNode(null);
		editor.setHoveredSegment(null);
		editor.setHoveredCrosswalk(null);
		editor.lightHandle(null);
		marquee.dispose();
	};

	return {
		adjustElevation,
		onMouseDown,
		onMouseMove,
		onMouseUp,
		onDoubleClick,
		onKeyDown,
		onKeyUp: offsetModifier,
		hints,
		cleanup
	};
}
