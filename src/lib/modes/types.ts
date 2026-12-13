export interface ModeHandlers {
	onMouseDown?: (event: MouseEvent) => void;
	// Return false when the pointer moved without changing the view or hints.
	onMouseMove?: (event: MouseEvent) => void | boolean;
	onMouseUp?: (event: MouseEvent) => void;
	onDoubleClick?: (event: MouseEvent) => void;
	onKeyUp?: (event: KeyboardEvent) => void;
	onKeyDown?: (event: KeyboardEvent) => void;
	refresh?: () => void;
	adjustElevation?: (delta: number) => void;
	hints?: () => Hint[];
	cleanup?: () => void;
}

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

export const DRAW_STYLES = ['straight', 'curve', 'circle'] as const;
export type DrawStyle = (typeof DRAW_STYLES)[number];
