import * as THREE from 'three';
import { SvelteSet } from 'svelte/reactivity';
import type { CameraState } from '$lib/core/types';
import { screenSizedMap } from './handle-shapes';
import { Ground } from './ground';
import { pixel, SUN } from './materials';
import { SCENE } from './road-palette';
import { frameHooks } from './guide-renderer';
import { fromPage } from '$lib/utils';

const WORLD_SIZE = 7200;
export const GRID_SUB = 10;
const GRID_MAIN = 50;
const GRID_COLOR = 0xffffff;
const GRID_SUB_OPACITY = 0.09;
const GRID_MAIN_OPACITY = 0.26;
const BASE_FRUSTUM = 500;
// How far past the world edge you can zoom out — 1.1 leaves a slim margin of
// void around the diorama at full zoom-out so the whole slab stays framed.
const WORLD_VIEW_MARGIN = 1.1;
const CAMERA_FOV = 45;
const CAMERA_NEAR = 1;
const CAMERA_FAR = 50000;
// Distance from the target at zoom 1, chosen so a top-down view frames
// BASE_FRUSTUM world units of height.
const BASE_DISTANCE = BASE_FRUSTUM / (2 * Math.tan((CAMERA_FOV * Math.PI) / 360));
const MIN_POLAR = 0.001;
const MAX_POLAR = (70 * Math.PI) / 180;
// Start tilted so it reads as 3D right away, while staying comfortable to edit.
const DEFAULT_POLAR = (45 * Math.PI) / 180;
// Start rotated 45° as well, so the square diorama faces the viewer corner-on.
const DEFAULT_AZIMUTH = Math.PI / 4;
const ORBIT_SPEED = 0.0035;
const KEY_PAN_SPEED = 1.2;
const KEY_ORBIT_SPEED = 4.0;
const KEY_ATTACK_TIME = 0.05;
const KEY_COAST_TIME = 0.2;
const PAN_VEL_EPSILON = 0.01;
const ORBIT_VEL_EPSILON = 0.0005;
const DRAG_SMOOTH_TIME = 0.1;
// Each wheel notch scales zoom by this factor (reciprocal in/out, so zooming in
// and out feel symmetric in log-space); zoom then eases in with a little inertia.
const ZOOM_FACTOR = 1.12;
const ZOOM_SMOOTH_TIME = 0.08;
const CAMERA_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE']);

// Stop easing once the remaining motion is too small to see.
const ease = (from: number, to: number, k: number) =>
	Math.abs(to - from) < 1e-6 ? to : from + (to - from) * k;

export class SceneManager {
	scene: THREE.Scene;
	camera: THREE.PerspectiveCamera;
	renderer: THREE.WebGLRenderer;
	readonly screenSized = screenSizedMap();
	// Called with world units per pixel before each frame draws, for overlays
	// laid out in screen pixels that a scale alone can't keep (dashed guides).
	readonly beforeFrame = frameHooks();
	// Work done once, first thing in the next frame (a drag's coalesced
	// rebuild), so that frame draws its result rather than the one before.
	nextFrame: (() => void) | null = null;

	private container: HTMLElement;
	private animationFrameId: number | null = null;
	private onFps: ((fps: number) => void) | null = null;
	private dirty = true;
	private lastView = new THREE.Matrix4();
	private viewRevision = $state(0);
	private frameCount = 0;
	private fpsWindowStart = 0;

	private zoom = 1;
	private targetX = 0;
	private targetZ = 0;
	private azimuth = DEFAULT_AZIMUTH; // rotation around Y
	private polar = DEFAULT_POLAR; // tilt from straight-down
	private goalZoom = 1;
	private goalTargetX = 0;
	private goalTargetZ = 0;
	private goalAzimuth = DEFAULT_AZIMUTH;
	private goalPolar = DEFAULT_POLAR;
	private panVelX = 0;
	private panVelZ = 0;
	private orbitVel = 0;
	private dragVelX = 0;
	private dragVelZ = 0;
	private lastMoveTime = 0;
	// Test/deep-link mode (?topdown) snaps instantly instead of easing.
	private instantCamera = false;
	// A view opened from a link is never saved over the city's own.
	private linkedView = false;

	private lastPersisted = '';
	private lastPersistTime = 0;
	onCameraPersist: ((camera: CameraState) => void) | null = null;

	private isPanning = false;
	private isOrbiting = false;
	private spaceDown = false;
	private heldKeys = new SvelteSet<string>();
	private lastMouseX = 0;
	private lastMouseY = 0;
	private lastFrameTime = 0;
	private raycaster = new THREE.Raycaster();
	private groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

	constructor(container: HTMLElement, onFps?: (fps: number) => void) {
		this.container = container;
		this.onFps = onFps ?? null;

		this.scene = new THREE.Scene();

		const aspect = container.clientWidth / container.clientHeight;
		this.camera = new THREE.PerspectiveCamera(CAMERA_FOV, aspect, CAMERA_NEAR, CAMERA_FAR);
		this.camera.up.set(0, 1, 0);

		this.renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
		this.renderer.setSize(container.clientWidth, container.clientHeight);
		this.renderer.setPixelRatio(window.devicePixelRatio);
		this.measurePixel();
		// Asking after each shader holds up the first frame until it has compiled.
		this.renderer.debug.checkShaderErrors = import.meta.env.DEV;
		this.renderer.shadowMap.enabled = true;
		this.renderer.shadowMap.type = THREE.PCFShadowMap;
		this.renderer.shadowMap.autoUpdate = false;
		container.appendChild(this.renderer.domElement);

		this.scene.background = new THREE.Color(SCENE.sky);
		this.scene.fog = this.haze;
		this.createLight();
		this.ground = new Ground(this.scene, WORLD_SIZE);
		this.createGrid();

		this.setupEventListeners();

		this.updateCamera();

		this.animate();
	}

	readonly ground: Ground;
	// The far ground fades into the sky, so the map has depth instead of an edge.
	private haze = new THREE.Fog(SCENE.sky);
	private sun = new THREE.DirectionalLight(0xfff1de, 2.4);

	private createLight() {
		this.scene.add(new THREE.HemisphereLight(0xe6eeff, 0xc2b7a2, 1.65));
		this.sun.castShadow = true;
		// About two shadow pixels for each one on screen, up to 4096.
		const { height } = this.renderer.domElement;
		this.sun.shadow.mapSize.setScalar(height > 1100 ? 4096 : 2048);
		this.sun.shadow.radius = 2.5;
		this.scene.add(this.sun, this.sun.target);
	}

	// One shadow map follows the view. It moves in steps, so panning and zooming
	// reuse the last one and its edges hold still on the ground.
	private aimSun() {
		const reach = 1.25 ** Math.ceil(Math.log(1.3 * this.getFrustumWidth()) / Math.log(1.25));
		const step = reach / 5;
		const x = Math.round(this.targetX / step) * step,
			z = Math.round(this.targetZ / step) * step;
		const { shadow, target, position } = this.sun;
		const { camera } = shadow;
		if (camera.right === reach && target.position.x === x && target.position.z === z) return false;
		camera.left = camera.bottom = -reach;
		camera.right = camera.top = reach;
		const away = 2 * reach + 200;
		camera.near = away - reach - 60;
		camera.far = away + reach + 60;
		camera.updateProjectionMatrix();
		shadow.normalBias = (3 * reach) / shadow.mapSize.x;
		// Upright faces lie almost along the light. Lift them clear of their own shadow.
		shadow.bias = -0.0007;
		target.position.set(x, 0, z);
		position.copy(target.position).addScaledVector(SUN, away);
		return true;
	}

	private grid: THREE.Group | null = null;

	private createGrid() {
		const make = (spacing: number, opacity: number) => {
			const helper = new THREE.GridHelper(
				WORLD_SIZE,
				Math.round(WORLD_SIZE / spacing),
				GRID_COLOR,
				GRID_COLOR
			);
			const material = helper.material as THREE.LineBasicMaterial;
			material.transparent = true;
			material.opacity = opacity;
			material.depthWrite = false;
			return helper;
		};

		const group = new THREE.Group();
		// Sit just above the grass, below the road layers, so it reads as a ground
		// grid the roads paint over rather than an overlay across everything.
		group.position.y = 0.04;
		group.visible = false;
		const sub = make(GRID_SUB, GRID_SUB_OPACITY);
		const main = make(GRID_MAIN, GRID_MAIN_OPACITY);
		main.position.y = 0.01; // draw the bolder lines over the fine ones
		group.add(sub, main);
		this.grid = group;
		this.scene.add(group);
	}

	invalidate = () => {
		this.dirty = true;
	};

	setGridVisible(visible: boolean) {
		if (this.grid) this.grid.visible = visible;
		this.invalidate();
	}

	private setupEventListeners() {
		const canvas = this.renderer.domElement;

		canvas.addEventListener('webglcontextrestored', this.invalidate);
		canvas.addEventListener('wheel', this.handleWheel.bind(this), { passive: false });
		canvas.addEventListener('mousedown', this.handleMouseDown.bind(this));
		canvas.addEventListener('mousemove', this.handleMouseMove.bind(this));
		window.addEventListener('mouseup', this.handleWindowMouseUp);
		canvas.addEventListener('mouseleave', this.handleMouseUp.bind(this));
		canvas.addEventListener('contextmenu', (event) => event.preventDefault());

		window.addEventListener('resize', this.handleResize);
		window.addEventListener('keydown', this.handleKeyDown);
		window.addEventListener('keyup', this.handleKeyUp);
		window.addEventListener('blur', this.handleBlur);
	}

	private handleKeyDown = (event: KeyboardEvent) => {
		if (!fromPage(event)) return;

		if (event.code === 'Space') {
			if (event.repeat) return;
			event.preventDefault();
			this.spaceDown = true;
			this.updateCursor();
			return;
		}
		// Shortcuts like ⌘S aren't camera moves; on macOS their key-up never
		// arrives, so the key would stay held and the camera would drift.
		if (CAMERA_KEYS.has(event.code) && !event.metaKey && !event.ctrlKey) {
			this.heldKeys.add(event.code);
			// From here on someone is flying it.
			this.instantCamera = false;
		}
	};

	private handleKeyUp = (event: KeyboardEvent) => {
		if (event.code === 'Space') {
			this.spaceDown = false;
			this.updateCursor();
			return;
		}
		this.heldKeys.delete(event.code);
	};

	private handleBlur = () => {
		// Losing focus (tab switch, alt-tab) would otherwise leave keys stuck down.
		this.heldKeys.clear();
		this.spaceDown = false;
		this.updateCursor();
	};

	private handleWheel(event: WheelEvent) {
		event.preventDefault();

		const factor = event.deltaY > 0 ? 1 / ZOOM_FACTOR : ZOOM_FACTOR;
		this.goalZoom = Math.max(this.minZoom(), Math.min(10, this.goalZoom * factor));
	}

	private handleMouseDown(event: MouseEvent) {
		if (event.button === 1) {
			event.preventDefault();
			this.isOrbiting = true;
			this.lastMouseX = event.clientX;
			this.lastMouseY = event.clientY;
			this.updateCursor();
			return;
		}
		if (event.button === 0 && (event.altKey || this.spaceDown)) {
			this.isPanning = true;
			this.lastMouseX = event.clientX;
			this.lastMouseY = event.clientY;
			this.panVelX = 0;
			this.panVelZ = 0;
			this.dragVelX = 0;
			this.dragVelZ = 0;
			this.lastMoveTime = performance.now();
			this.updateCursor();
		}
	}

	private handleMouseMove(event: MouseEvent) {
		const dx = event.clientX - this.lastMouseX;
		const dy = event.clientY - this.lastMouseY;

		if (this.isOrbiting) {
			this.goalAzimuth -= dx * ORBIT_SPEED;
			this.goalPolar = Math.max(MIN_POLAR, Math.min(MAX_POLAR, this.goalPolar - dy * ORBIT_SPEED));
			this.lastMouseX = event.clientX;
			this.lastMouseY = event.clientY;
			return;
		}

		if (this.isPanning) {
			const wpp = this.worldPerPixel();
			const rightX = Math.cos(this.azimuth);
			const rightZ = -Math.sin(this.azimuth);
			const upX = -Math.sin(this.azimuth);
			const upZ = -Math.cos(this.azimuth);
			const moveX = -(dx * rightX - dy * upX) * wpp;
			const moveZ = -(dx * rightZ - dy * upZ) * wpp;
			this.goalTargetX += moveX;
			this.targetX += moveX;
			this.goalTargetZ += moveZ;
			this.targetZ += moveZ;
			this.clampTarget();

			// Track drag velocity so releasing throws the pan into a coast.
			const now = performance.now();
			const dt = (now - this.lastMoveTime) / 1000;
			if (dt > 0) {
				this.dragVelX = moveX / dt;
				this.dragVelZ = moveZ / dt;
			}
			this.lastMoveTime = now;

			this.lastMouseX = event.clientX;
			this.lastMouseY = event.clientY;
		}
	}

	private handleWindowMouseUp = () => this.handleMouseUp();

	private handleMouseUp() {
		if (this.isPanning) {
			// Throw the pan into a coast using the recent drag velocity, unless the
			// cursor was held still just before release.
			const stillFor = (performance.now() - this.lastMoveTime) / 1000;
			if (stillFor < 0.05) {
				this.panVelX = this.dragVelX;
				this.panVelZ = this.dragVelZ;
			}
			this.dragVelX = 0;
			this.dragVelZ = 0;
		}
		if (this.isPanning || this.isOrbiting) {
			this.isPanning = false;
			this.isOrbiting = false;
			this.updateCursor();
		}
	}

	private updateCursor() {
		const canvas = this.renderer.domElement;
		if (this.isOrbiting) canvas.style.cursor = 'move';
		else if (this.isPanning) canvas.style.cursor = 'grabbing';
		else if (this.spaceDown) canvas.style.cursor = 'grab';
		else canvas.style.cursor = 'default';
	}

	isCameraPanning() {
		return this.isPanning || this.isOrbiting;
	}

	// Force a flat top-down view (heading reset, no tilt) and disable inertia, so
	// the e2e harness and deep links get a deterministic, linear screen-to-world
	// mapping with no easing settling time.
	setTopDown() {
		this.instantCamera = this.linkedView = true;
		this.goalAzimuth = this.azimuth = 0;
		this.goalPolar = this.polar = MIN_POLAR;
		this.updateCamera();
	}

	// True once ?topdown / the screenshot camera has fixed a deterministic view;
	// the editor then leaves the camera alone instead of applying a city's saved one.
	isDeterministicCamera() {
		return this.linkedView;
	}

	getCameraState(): CameraState {
		return {
			zoom: this.goalZoom,
			targetX: this.goalTargetX,
			targetZ: this.goalTargetZ,
			azimuth: this.goalAzimuth,
			polar: this.goalPolar
		};
	}

	setCameraState(camera: CameraState) {
		this.applyCameraState(camera);
		this.lastPersisted = JSON.stringify(this.getCameraState());
		this.updateCamera();
	}

	resetCamera() {
		this.setCameraState({
			zoom: 1,
			targetX: 0,
			targetZ: 0,
			azimuth: DEFAULT_AZIMUTH,
			polar: DEFAULT_POLAR
		});
	}

	// A fixed view for links and headless screenshots (?cam=x,z,zoom), straight
	// down unless the link also gives a heading and a tilt in degrees.
	setScreenshotCamera(targetX: number, targetZ: number, zoom: number, heading = 0, tilt = 0) {
		this.instantCamera = this.linkedView = true;
		const [azimuth, polar] = [heading, tilt].map(THREE.MathUtils.degToRad);
		this.applyCameraState({ zoom, targetX, targetZ, azimuth, polar });
		this.updateCamera();
	}

	private applyCameraState(c: CameraState) {
		this.zoom = this.goalZoom = Math.max(this.minZoom(), Math.min(10, c.zoom));
		this.targetX = this.goalTargetX = c.targetX;
		this.targetZ = this.goalTargetZ = c.targetZ;
		this.azimuth = this.goalAzimuth = c.azimuth;
		this.polar = this.goalPolar = Math.max(MIN_POLAR, Math.min(MAX_POLAR, c.polar));
		this.clampTarget();
	}

	private maybePersistCamera() {
		if (this.linkedView) return;
		const snapshot = JSON.stringify(this.getCameraState());
		if (snapshot === this.lastPersisted) return;
		this.lastPersisted = snapshot;
		this.onCameraPersist?.(this.getCameraState());
	}

	private measurePixel() {
		const { height } = this.renderer.domElement;
		pixel.value = (2 * Math.tan((CAMERA_FOV * Math.PI) / 360)) / height;
	}

	private handleResize = () => {
		const width = this.container.clientWidth;
		const height = this.container.clientHeight;

		this.renderer.setSize(width, height);
		this.measurePixel();
		this.camera.aspect = width / height;
		this.camera.updateProjectionMatrix();
		this.updateCamera();
		this.invalidate();
		this.viewRevision++;
	};

	private getFrustumWidth() {
		return BASE_FRUSTUM / this.zoom;
	}

	private minZoom() {
		return BASE_FRUSTUM / (WORLD_SIZE * WORLD_VIEW_MARGIN);
	}

	// Keep the look-at target within the world so you can't pan off into the void
	// around the diorama. Clamps both rendered and goal so they stay in lock-step.
	private clampTarget() {
		const half = WORLD_SIZE / 2;
		this.goalTargetX = Math.max(-half, Math.min(half, this.goalTargetX));
		this.goalTargetZ = Math.max(-half, Math.min(half, this.goalTargetZ));
		this.targetX = Math.max(-half, Math.min(half, this.targetX));
		this.targetZ = Math.max(-half, Math.min(half, this.targetZ));
	}

	private integrateKeyboardMomentum(dt: number) {
		let forward = 0;
		let strafe = 0;
		if (this.heldKeys.has('KeyW')) forward += 1;
		if (this.heldKeys.has('KeyS')) forward -= 1;
		if (this.heldKeys.has('KeyD')) strafe += 1;
		if (this.heldKeys.has('KeyA')) strafe -= 1;
		let targetVelX = 0;
		let targetVelZ = 0;
		if (forward !== 0 || strafe !== 0) {
			const rightX = Math.cos(this.azimuth);
			const rightZ = -Math.sin(this.azimuth);
			const upX = -Math.sin(this.azimuth);
			const upZ = -Math.cos(this.azimuth);
			const inv = 1 / Math.hypot(forward, strafe); // normalise diagonals
			const speed = KEY_PAN_SPEED * this.getFrustumWidth();
			targetVelX = (strafe * rightX + forward * upX) * inv * speed;
			targetVelZ = (strafe * rightZ + forward * upZ) * inv * speed;
		}
		const panMoving = targetVelX !== 0 || targetVelZ !== 0;
		const panK = 1 - Math.exp(-dt / (panMoving ? KEY_ATTACK_TIME : KEY_COAST_TIME));
		this.panVelX += (targetVelX - this.panVelX) * panK;
		this.panVelZ += (targetVelZ - this.panVelZ) * panK;
		if (Math.abs(this.panVelX) < PAN_VEL_EPSILON) this.panVelX = 0;
		if (Math.abs(this.panVelZ) < PAN_VEL_EPSILON) this.panVelZ = 0;

		// Orbit: the same momentum treatment for Q/E.
		let orbitDir = 0;
		if (this.heldKeys.has('KeyE')) orbitDir += 1;
		if (this.heldKeys.has('KeyQ')) orbitDir -= 1;
		const targetOrbitVel = orbitDir * KEY_ORBIT_SPEED;
		const orbitK = 1 - Math.exp(-dt / (orbitDir !== 0 ? KEY_ATTACK_TIME : KEY_COAST_TIME));
		this.orbitVel += (targetOrbitVel - this.orbitVel) * orbitK;
		if (Math.abs(this.orbitVel) < ORBIT_VEL_EPSILON) this.orbitVel = 0;

		// Apply the velocities to both rendered and goal, so the drag-smoothing pass
		// sees only drag error, never the keyboard motion.
		if (this.panVelX !== 0 || this.panVelZ !== 0) {
			this.goalTargetX += this.panVelX * dt;
			this.goalTargetZ += this.panVelZ * dt;
			this.targetX += this.panVelX * dt;
			this.targetZ += this.panVelZ * dt;
			this.clampTarget();
		}
		if (this.orbitVel !== 0) {
			const da = this.orbitVel * dt;
			this.azimuth += da;
			this.goalAzimuth += da;
		}
	}

	private stepCamera(dt: number) {
		if (this.instantCamera) {
			this.zoom = this.goalZoom;
			this.targetX = this.goalTargetX;
			this.targetZ = this.goalTargetZ;
			this.azimuth = this.goalAzimuth;
			this.polar = this.goalPolar;
			this.panVelX = this.panVelZ = this.orbitVel = 0;
			this.updateCamera();
			return;
		}

		if (dt > 0) this.integrateKeyboardMomentum(dt);

		// Drag-driven axes ease toward their goals; zoom settles faster so it
		// doesn't keep drifting after the wheel stops.
		const kDrag = dt > 0 ? 1 - Math.exp(-dt / DRAG_SMOOTH_TIME) : 1;
		const kZoom = dt > 0 ? 1 - Math.exp(-dt / ZOOM_SMOOTH_TIME) : 1;
		this.zoom = ease(this.zoom, this.goalZoom, kZoom);
		this.targetX = ease(this.targetX, this.goalTargetX, kDrag);
		this.targetZ = ease(this.targetZ, this.goalTargetZ, kDrag);
		this.azimuth = ease(this.azimuth, this.goalAzimuth, kDrag);
		this.polar = ease(this.polar, this.goalPolar, kDrag);

		this.updateCamera();
	}

	private updateCamera() {
		const distance = BASE_DISTANCE / this.zoom;
		const sinPolar = Math.sin(this.polar);
		const offsetX = distance * sinPolar * Math.sin(this.azimuth);
		const offsetZ = distance * sinPolar * Math.cos(this.azimuth);
		const offsetY = distance * Math.cos(this.polar);

		this.camera.position.set(this.targetX + offsetX, offsetY, this.targetZ + offsetZ);
		this.camera.lookAt(this.targetX, 0, this.targetZ);
		this.haze.near = 2.2 * distance;
		this.haze.far = 9 * distance + 1800;
	}

	private animate = () => {
		this.animationFrameId = requestAnimationFrame(this.animate);

		const now = performance.now();
		// Clamp dt so a backgrounded tab doesn't resume with a huge camera jump.
		const dt = this.lastFrameTime === 0 ? 0 : Math.min(0.1, (now - this.lastFrameTime) / 1000);
		this.lastFrameTime = now;
		this.stepCamera(dt);

		const work = this.nextFrame;
		this.nextFrame = null;
		work?.();

		if (now - this.lastPersistTime > 250) {
			this.maybePersistCamera();
			this.lastPersistTime = now;
		}

		this.camera.updateMatrix();
		const moved = !this.lastView.equals(this.camera.matrix);
		const changed = this.dirty || !!work;
		if (changed || moved) {
			this.dirty = false;
			const worldPerPixel = this.worldPerPixel();
			// Zoom can replace handles. Size the ones this frame will actually draw.
			for (const hook of this.beforeFrame) hook(worldPerPixel);
			for (const [object, most] of this.screenSized)
				object.scale.setScalar(Math.min(worldPerPixel, most));
			this.renderer.shadowMap.needsUpdate = this.aimSun() || changed;
			this.renderer.render(this.scene, this.camera);
			this.frameCount++;
			if (moved) {
				this.lastView.copy(this.camera.matrix);
				this.viewRevision++;
			}
		}

		if (!this.fpsWindowStart) this.fpsWindowStart = now;
		if (now - this.fpsWindowStart >= 500) {
			this.onFps?.(Math.round((this.frameCount * 1000) / (now - this.fpsWindowStart)));
			this.frameCount = 0;
			this.fpsWindowStart = now;
		}
	};

	// World units per screen pixel at the current zoom — hit areas and snap
	// radii are sized in pixels and converted through this, so they stay a
	// constant finger-size on screen at any zoom.
	worldPerPixel(): number {
		const height = this.container.clientHeight;
		if (height <= 0) return 1;
		return this.getFrustumWidth() / height;
	}

	private pointerRay(screenX: number, screenY: number) {
		const rect = this.renderer.domElement.getBoundingClientRect();
		const ndcX = ((screenX - rect.left) / rect.width) * 2 - 1;
		const ndcY = -((screenY - rect.top) / rect.height) * 2 + 1;

		this.raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);
		return this.raycaster;
	}

	roadPoint(screenX: number, screenY: number, raised: Set<THREE.Group>) {
		if (raised.size) {
			const ray = this.pointerRay(screenX, screenY);
			const hit = ray
				.intersectObjects([...raised])
				.find((h) => h.object instanceof THREE.Mesh && !(h.object instanceof THREE.InstancedMesh));
			if (hit)
				return { x: hit.point.x, z: hit.point.z, height: hit.point.y - hit.object.position.y };
		}
		return { ...this.screenToWorld(screenX, screenY), height: 0 };
	}

	screenToWorld(screenX: number, screenY: number, height = 0): { x: number; z: number } {
		const raycaster = this.pointerRay(screenX, screenY);
		const hit = new THREE.Vector3();
		const plane = height ? new THREE.Plane(this.groundPlane.normal, -height) : this.groundPlane;
		if (raycaster.ray.intersectPlane(plane, hit)) {
			return { x: hit.x, z: hit.z };
		}

		// Ray points above the horizon (only possible at a steep tilt) — fall back
		// to the look-at target so drawing and snapping still get an in-world point.
		return { x: this.targetX, z: this.targetZ };
	}

	worldToScreen(worldX: number, worldZ: number, height = 0): { x: number; y: number } {
		void this.viewRevision;
		const rect = this.renderer.domElement.getBoundingClientRect();
		const ndc = new THREE.Vector3(worldX, height, worldZ).project(this.camera);
		return {
			x: rect.left + ((ndc.x + 1) / 2) * rect.width,
			y: rect.top + ((1 - ndc.y) / 2) * rect.height
		};
	}

	getCanvas() {
		return this.renderer.domElement;
	}

	dispose() {
		if (this.animationFrameId !== null) {
			cancelAnimationFrame(this.animationFrameId);
		}

		window.removeEventListener('resize', this.handleResize);
		window.removeEventListener('keydown', this.handleKeyDown);
		window.removeEventListener('keyup', this.handleKeyUp);
		window.removeEventListener('blur', this.handleBlur);
		window.removeEventListener('mouseup', this.handleWindowMouseUp);

		this.ground.destroy();
		this.renderer.domElement.remove();
		this.renderer.dispose();

		this.scene.traverse((object) => {
			if (object instanceof THREE.Mesh) {
				object.geometry.dispose();
				const material = object.material;
				if (Array.isArray(material)) {
					material.forEach((m) => m.dispose());
				} else if (material instanceof THREE.Material) {
					material.dispose();
				}
			}
		});
	}
}
