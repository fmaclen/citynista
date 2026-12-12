import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import type { Graph } from '../src/lib/core/graph';
import { RoadRenderer } from '../src/lib/rendering/road-renderer';
import { takeWork } from '../src/lib/road-model/work';
import { liveShape } from './model';

// The work one drag frame does on the neighbourhood example, in the drag
// cases of scripts/measure-drag.ts, held to the figures below. The frame is
// the graph moved and the road renderer updated; the editor's mouse handler
// and the handles, rings and selection drawn after the roads are not in it
// (the script's counts, read in the browser, are the whole frame). A count
// that changes fails its case: a change that means to do more per frame
// raises its figure in the same change, and one that does less lowers it.

const FIGURES = {
	'busiest junction (node-118)': { junctions: 7, roads: 7, stages: 2, cuts: 194 },
	'loose footpath node (node-28)': { junctions: 0, roads: 2, stages: 1, cuts: 1 },
	'crosswalk slid (node-29)': { junctions: 0, roads: 3, stages: 2, cuts: 11 },
	'street grid': { junctions: 42, roads: 58, stages: 3, cuts: 1172 }
};

// Each case picks what it drags, then moves it half a metre a step, as a
// mouse move does (modes/select.ts). The street grid is what its box in
// measure-drag.ts selects; dragged as a group, its joined path ends stay on
// what they are joined to and its crosswalk keeps its place on its road.
const nudge = (graph: Graph, id: string) => {
	const node = graph.nodes.get(id)!;
	return () => (node.x += 0.5);
};
const CASES: Record<keyof typeof FIGURES, (graph: Graph) => () => void> = {
	'busiest junction (node-118)': (graph) => nudge(graph, 'node-118'),
	'loose footpath node (node-28)': (graph) => nudge(graph, 'node-28'),
	'crosswalk slid (node-29)': (graph) => {
		const node = graph.nodes.get('node-29')!;
		const road = graph.segments.get(node.crosswalk!.road)!;
		const [a, b] = [graph.nodes.get(road.startNodeId)!, graph.nodes.get(road.endNodeId)!];
		const step = 0.5 / Math.hypot(b.x - a.x, b.y - a.y);
		return () =>
			graph.anchors.set(node, { crosswalk: { ...node.crosswalk!, t: node.crosswalk!.t + step } });
	},
	'street grid': (graph) => {
		const nodes = [...graph.nodes.values()].filter(
			(n) => n.x >= -140 && n.x <= 285 && n.y >= -315 && n.y <= -45 && !n.joined && !n.crosswalk
		);
		return () => nodes.forEach((n) => (n.x += 0.5));
	}
};

const example = JSON.parse(readFileSync('static/examples/neighbourhood.json', 'utf8')).graph;

test.each(Object.keys(CASES) as (keyof typeof FIGURES)[])(
	'a drag frame does the work its figures say: %s',
	(name) => {
		const graph = liveShape(example);
		const renderer = new RoadRenderer(new THREE.Scene());
		const move = CASES[name](graph);
		renderer.update(graph);
		// The first move also redraws pieces the opening build left as they
		// were; the second is a drag frame like every one after it.
		move();
		renderer.update(graph);
		takeWork();
		move();
		renderer.update(graph);
		expect(takeWork()).toEqual(FIGURES[name]);
	}
);
