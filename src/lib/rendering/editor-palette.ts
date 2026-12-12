export const HOVER_COLOR = 0x67e8f9; // cyan — hover / active / marquee
export const SELECT_COLOR = 0xfacc15; // yellow — selected / committed
export const DANGER_COLOR = 0xef4444; // red — delete, an invalid drop, a dead end
export const VALID_COLOR = 0x22c55e; // green — a valid drop
export const SIGN_BLUE = 0x1d4ed8; // a road sign's blue face

// Node rings are a fixed size on screen, and the ring is the node's click
// area: zoomed in, the roads between close nodes come clear of their rings.
// The ring's stroke, and the marquee frame's, are screen pixels too.
export const NODE_RING_PX = 20;
export const RING_THICKNESS_PX = 3;

export const HANDLE_FILL = 0xffffff;
export type HandleState = 'rest' | 'hover' | 'active' | 'valid' | 'danger';
export const HANDLE_STATE_COLOR: Record<HandleState, number> = {
	rest: HANDLE_FILL,
	hover: HOVER_COLOR,
	active: SELECT_COLOR,
	valid: VALID_COLOR,
	danger: DANGER_COLOR
};
export const HANDLE_OUTLINE_COLOR = 0x111827;
export const HANDLE_OUTLINE_PX = 1.5;
// How far past a handle's drawn shape a press still picks it.
export const HANDLE_HIT_SLACK_PX = 4;

export const LANE_DOT_PX = 6;
export const LANE_DOT_MAX_RADIUS = 1.2;
