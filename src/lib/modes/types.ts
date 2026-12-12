export interface ModeHandlers {
	onMouseDown?: (event: MouseEvent) => void;
	onMouseMove?: (event: MouseEvent) => void;
	onMouseUp?: (event: MouseEvent) => void;
	onDoubleClick?: (event: MouseEvent) => void;
	onKeyUp?: (event: KeyboardEvent) => void;
	onKeyDown?: (event: KeyboardEvent) => void;
	// Redraws the preview after a setting it reads changes under it.
	refresh?: () => void;
	// The keys that would change what is under way right now; none for a
	// tool merely armed.
	hints?: () => Hint[];
	cleanup?: () => void;
}

// A key hint (KeyHints.svelte): the keys, any one of which does what the
// label says. 'Mod' is ⌘ on a Mac and Ctrl elsewhere.
export interface Hint {
	warning?: boolean;
	keys: string[];
	label: string;
}

// 'connector' and 'place' are transient editing modes; they are not toolbar
// modes.
export type Mode =
	| 'draw'
	| 'circle'
	| 'select'
	| 'bulldoze'
	| 'split'
	| 'crosswalk'
	| 'connector'
	| 'place';

// How an armed preset lays roads, in the order Tab cycles them. Straight and
// curve are draw mode (curve bends a road on from the one it continues);
// circle is circle mode.
export const DRAW_STYLES = ['straight', 'curve', 'circle'] as const;
export type DrawStyle = (typeof DRAW_STYLES)[number];
