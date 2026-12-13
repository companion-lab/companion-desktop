// Browser-mode 3D stage rendered behind the avatar: a perspective grid floor,
// a soft spotlight cone, an optional GLB model and a drifting camera.
//
// Three.js (and GLTFLoader, only when a model is configured) are imported
// lazily so nothing downloads unless the 3D stage is actually selected; the
// CSS sky gradient stays visible underneath while they load (and if WebGL
// fails).
//
// The canvas is decoration only: pointer-events none, and the avatar engine's
// own transparent canvas renders above it.

import {
  useEffect,
  useRef,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type {
  LineBasicMaterial,
  Material,
  Mesh,
  MeshBasicMaterial,
  Object3D,
  Vector3,
} from "three";
import type { StageModelPrefs, StagePresetId } from "../../background-prefs";
import { backgroundModelUrl } from "../../background-images";
import { STAGE_PRESETS, stageCss, type StagePreset } from "./stage-presets";

type ThreeModule = typeof import("three");
type GltfLoader = import("three/examples/jsm/loaders/GLTFLoader.js").GLTFLoader;

type StageConfig = {
  preset: StagePreset;
  intensity: number;
  showGrid: boolean;
  model: StageModelPrefs;
};

type Axis = "x" | "y" | "z";

type StageHandle = {
  apply: (cfg: StageConfig) => void;
  dispose: () => void;
  /** Preview viewport controls (camera orbit/pan/zoom). */
  orbit: (dx: number, dy: number) => void;
  pan: (dx: number, dy: number) => void;
  zoom: (deltaY: number) => void;
  resetView: () => void;
  /** World units per CSS pixel at the model plane for the current view. */
  worldPerPx: () => number;
  /** Gizmo arrow under a normalized device coordinate (preview only). */
  pickGizmo: (ndcX: number, ndcY: number) => Axis | null;
  /** World-space delta along `axis` for a screen-space drag. */
  axisDrag: (axis: Axis, dxPx: number, dyPx: number) => number;
};

/**
 * World Y of the character's feet. The avatar engine lifts the VRM root to
 * 0.6 (plugin-repos/companion-plugin-vrm/src/engine/engine.ts), and the model
 * origin is the feet, so the stage floor lives on the same plane. With the
 * matching camera (below) that makes "model bottom at this Y" read as
 * "standing under the character".
 */
const CHARACTER_FEET_Y = 0.6;

type StageOptions = {
  /** Ghost figure marking the character (preview only). */
  characterGuide?: boolean;
  /** Draggable move gizmo (preview only). */
  gizmo?: boolean;
};

function createStage(
  THREE: ThreeModule,
  canvas: HTMLCanvasElement,
  options: StageOptions = {},
): StageHandle {
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x030014, 6, 26);

  // ── Move gizmo (preview only): Blender-style axis arrows ─────────────────
  const gizmo = new THREE.Group();
  gizmo.visible = options.gizmo ?? false;
  // Fixed at the character's center (mid-height on the stage axis): always in
  // the middle of the viewport, whatever the model's offset is.
  gizmo.position.set(0, 1.4, 0);
  scene.add(gizmo);
  const gizmoHandles: Object3D[] = [];
  const axisColors = { x: 0xff4d4d, y: 0x4ade80, z: 0x60a5fa } as const;
  const addGizmoAxis = (axis: Axis, dir: Vector3) => {
    const g = new THREE.Group();
    g.userData.axis = axis;
    const mat = new THREE.MeshBasicMaterial({
      color: axisColors[axis],
      depthTest: false,
      transparent: true,
    });
    const shaft = new THREE.Mesh(
      new THREE.CylinderGeometry(0.022, 0.022, 0.8, 10),
      mat,
    );
    shaft.position.copy(dir).multiplyScalar(0.4);
    shaft.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
    const tip = new THREE.Mesh(new THREE.ConeGeometry(0.075, 0.22, 14), mat);
    tip.position.copy(dir).multiplyScalar(0.91);
    tip.quaternion.copy(shaft.quaternion);
    shaft.renderOrder = 10;
    tip.renderOrder = 10;
    g.add(shaft, tip);
    gizmo.add(g);
    gizmoHandles.push(g);
  };
  // Center hub so the gizmo's origin is easy to spot.
  const hub = new THREE.Mesh(
    new THREE.SphereGeometry(0.05, 12, 12),
    new THREE.MeshBasicMaterial({
      color: 0xffffff,
      depthTest: false,
      transparent: true,
    }),
  );
  hub.renderOrder = 10;
  gizmo.add(hub);
  addGizmoAxis("x", new THREE.Vector3(1, 0, 0));
  addGizmoAxis("y", new THREE.Vector3(0, 1, 0));
  addGizmoAxis("z", new THREE.Vector3(0, 0, 1));

  // Match the avatar engine's camera (plugin-repos/companion-plugin-vrm/
  // src/engine/scene.ts): same position, target and FOV. Both canvases cover
  // the same viewport, so world Y projects identically in both and the stage
  // floor can line up with the character's feet plane.
  const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 200);
  camera.position.set(0, 1.4, 4);
  camera.lookAt(0, 1.4, 0);

  // Preview viewport: orbit/pan/zoom around the character. Starts exactly on
  // the matched camera (azimuth 0, elevation 0, distance 4) so floor/feet
  // alignment is exact until the user orbits; resetView restores it.
  const view = {
    azimuth: 0,
    elevation: 0,
    distance: 4,
    target: new THREE.Vector3(0, 1.4, 0),
  };
  const applyView = () => {
    const cosEl = Math.cos(view.elevation);
    camera.position.set(
      view.target.x + view.distance * Math.sin(view.azimuth) * cosEl,
      view.target.y + view.distance * Math.sin(view.elevation),
      view.target.z + view.distance * Math.cos(view.azimuth) * cosEl,
    );
    camera.lookAt(view.target);
    // Keep the gizmo the same apparent size at any zoom.
    gizmo.scale.setScalar(view.distance / 4);
  };
  const worldPerPx = () =>
    (2 * view.distance * Math.tan((camera.fov * Math.PI) / 360)) /
    (canvas.clientHeight || 1);
  const orbit = (dx: number, dy: number) => {
    view.azimuth -= dx * 0.008;
    view.elevation = Math.max(-0.35, Math.min(1.2, view.elevation + dy * 0.008));
    applyView();
  };
  const pan = (dx: number, dy: number) => {
    camera.updateMatrixWorld();
    const wpp = worldPerPx();
    const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
    view.target.addScaledVector(right, -dx * wpp);
    view.target.addScaledVector(up, dy * wpp);
    applyView();
  };
  const zoom = (deltaY: number) => {
    view.distance = Math.max(1, Math.min(16, view.distance * (deltaY > 0 ? 1.1 : 0.9)));
    applyView();
  };
  const resetView = () => {
    view.azimuth = 0;
    view.elevation = 0;
    view.distance = 4;
    view.target.set(0, 1.4, 0);
    applyView();
  };

  const raycaster = new THREE.Raycaster();
  const pickGizmo = (ndcX: number, ndcY: number): Axis | null => {
    if (!gizmo.visible) return null;
    raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), camera);
    const hits = raycaster.intersectObjects(gizmoHandles, true);
    for (const hit of hits) {
      let o: Object3D | null = hit.object;
      while (o && !o.userData.axis) o = o.parent;
      if (o?.userData.axis) return o.userData.axis as Axis;
    }
    return null;
  };
  const axisDrag = (axis: Axis, dxPx: number, dyPx: number): number => {
    const dir =
      axis === "x"
        ? new THREE.Vector3(1, 0, 0)
        : axis === "y"
          ? new THREE.Vector3(0, 1, 0)
          : new THREE.Vector3(0, 0, 1);
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    // Screen-space direction of one world unit along the axis.
    const a = gizmo.position.clone().project(camera);
    const b = gizmo.position.clone().add(dir).project(camera);
    const sx = (b.x - a.x) * 0.5 * w;
    const sy = -(b.y - a.y) * 0.5 * h;
    const len2 = sx * sx + sy * sy;
    if (len2 < 1e-6) return 0;
    // Least-squares projection of the mouse delta onto that direction.
    return (dxPx * sx + dyPx * sy) / len2;
  };

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setClearColor(0x000000, 0);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  // Lights only matter for GLB models (the grid/cone/glow use unlit basic
  // materials and ignore them).
  scene.add(new THREE.AmbientLight(0xffffff, 0.6));
  const hemi = new THREE.HemisphereLight(0xffffff, 0x111122, 1.1);
  scene.add(hemi);
  const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
  keyLight.position.set(3, 6, 4);
  scene.add(keyLight);
  const rimLight = new THREE.DirectionalLight(0xffffff, 1);
  rimLight.position.set(-4, 3, -5);
  scene.add(rimLight);

  // Grid floor on the character's feet plane: the classic infinite-stage look.
  const grid = new THREE.GridHelper(80, 80);
  grid.position.y = CHARACTER_FEET_Y;
  scene.add(grid);
  const gridMat = grid.material as LineBasicMaterial;

  // Warm pool of light on the floor under the avatar.
  const floorGlow = new THREE.Mesh(
    new THREE.CircleGeometry(3, 64),
    new THREE.MeshBasicMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
  );
  floorGlow.rotation.x = -Math.PI / 2;
  floorGlow.position.y = CHARACTER_FEET_Y + 0.01;
  scene.add(floorGlow);
  const glowMat = floorGlow.material as MeshBasicMaterial;

  // Spotlight cone from above (open-ended so it never caps the view).
  const cone = new THREE.Mesh(
    new THREE.ConeGeometry(2.2, 6, 48, 1, true),
    new THREE.MeshBasicMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
    }),
  );
  cone.position.set(0, CHARACTER_FEET_Y + 3, 0);
  scene.add(cone);
  const coneMat = cone.material as MeshBasicMaterial;

  // Ghost figure marking where the companion stands (preview only): capsule
  // body, head and a ring on the feet plane.
  const guide = new THREE.Group();
  guide.visible = options.characterGuide ?? false;
  const guideMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.09,
    depthWrite: false,
  });
  const guideBody = new THREE.Mesh(new THREE.CapsuleGeometry(0.22, 1, 8, 16), guideMat);
  guideBody.position.y = CHARACTER_FEET_Y + 0.72;
  const guideHead = new THREE.Mesh(new THREE.SphereGeometry(0.17, 16, 16), guideMat);
  guideHead.position.y = CHARACTER_FEET_Y + 1.52;
  const guideFeetMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.35,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const guideFeet = new THREE.Mesh(new THREE.RingGeometry(0.24, 0.3, 32), guideFeetMat);
  guideFeet.rotation.x = -Math.PI / 2;
  guideFeet.position.y = CHARACTER_FEET_Y + 0.005;
  guide.add(guideBody, guideHead, guideFeet);
  scene.add(guide);

  // ── Optional GLB stage model ────────────────────────────────────────────
  let modelPivot: Object3D | null = null;
  let modelToken = 0;
  let lastModelKey = "";
  let loaderPromise: Promise<GltfLoader> | null = null;
  // Latest model prefs (placement can change while the GLB is still loading).
  let currentModel: StageModelPrefs = {
    source: "none",
    url: "",
    uploadId: null,
    scale: 1,
    offset: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0 },
  };

  /** User placement on top of the auto-fit: size, offset and rotation. */
  const applyModelTransform = () => {
    const rad = Math.PI / 180;
    if (modelPivot) {
      modelPivot.scale.setScalar(currentModel.scale);
      modelPivot.position.set(
        currentModel.offset.x,
        currentModel.offset.y,
        currentModel.offset.z,
      );
      modelPivot.rotation.set(
        currentModel.rotation.x * rad,
        currentModel.rotation.y * rad,
        currentModel.rotation.z * rad,
      );
    }
  };

  const getLoader = (): Promise<GltfLoader> => {
    if (!loaderPromise) {
      loaderPromise = import("three/examples/jsm/loaders/GLTFLoader.js").then(
        (m) => new m.GLTFLoader(),
      );
    }
    return loaderPromise;
  };

  const disposeMaterial = (mat: Material) => {
    for (const value of Object.values(mat)) {
      if (value instanceof THREE.Texture) value.dispose();
    }
    mat.dispose();
  };

  const disposeObject = (obj: Object3D) => {
    obj.traverse((child) => {
      const mesh = child as Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mat = mesh.material;
      if (Array.isArray(mat)) mat.forEach(disposeMaterial);
      else if (mat) disposeMaterial(mat);
    });
  };

  const clearModel = () => {
    if (!modelPivot) return;
    scene.remove(modelPivot);
    disposeObject(modelPivot);
    modelPivot = null;
  };

  /** Center the model on the origin, scale it to fit inside the stage view
   *  and put its lowest point on the floor. Returns the pivot that owns the
   *  transform. */
  const fitModel = (obj: Object3D): Object3D => {
    const box = new THREE.Box3().setFromObject(obj);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    // Fit the camera frustum at the model plane (80% margin) instead of a
    // fixed size: wide models (a car) were overflowing the narrow portrait
    // stage before. Always fit against the companion window's aspect (not the
    // canvas's) so the wide editor preview and the real window agree on the
    // base scale for the same GLB.
    const aspect = REFERENCE_ASPECT;
    const maxH = VISIBLE_WORLD_HEIGHT * 0.8;
    const maxW = VISIBLE_WORLD_HEIGHT * aspect * 0.8;
    const scale = Math.min(
      maxW / Math.max(size.x, 0.001),
      maxH / Math.max(size.y, 0.001),
    );
    obj.scale.setScalar(scale);
    // Lowest point on the character's feet plane, centered left/right.
    obj.position.set(
      -center.x * scale,
      CHARACTER_FEET_Y - box.min.y * scale,
      -center.z * scale,
    );
    const pivot = new THREE.Group();
    pivot.add(obj);
    return pivot;
  };

  const applyModel = (m: StageModelPrefs) => {
    const token = ++modelToken;
    clearModel();
    if (m.source === "none") return;

    void (async () => {
      let src: string | null = null;
      let isObjectUrl = false;
      if (m.source === "upload") {
        if (!m.uploadId) return;
        src = await backgroundModelUrl(m.uploadId);
        isObjectUrl = true;
      } else {
        src = m.url.trim() || null;
      }
      if (!src || token !== modelToken) {
        if (isObjectUrl && src) URL.revokeObjectURL(src);
        return;
      }
      const loader = await getLoader();
      if (token !== modelToken) {
        if (isObjectUrl) URL.revokeObjectURL(src);
        return;
      }
      const release = () => {
        if (isObjectUrl && src) URL.revokeObjectURL(src);
      };
      loader.load(
        src,
        (gltf) => {
          release();
          if (token !== modelToken) {
            disposeObject(gltf.scene);
            return;
          }
          modelPivot = fitModel(gltf.scene);
          scene.add(modelPivot);
          applyModelTransform();
        },
        undefined,
        (err) => {
          release();
          console.warn("3D stage model failed to load:", err);
        },
      );
    })();
  };

  const apply = ({ preset, intensity, showGrid, model }: StageConfig) => {
    const k = Math.max(0, Math.min(100, intensity)) / 100;
    if (scene.fog instanceof THREE.Fog) scene.fog.color.set(preset.fog);
    gridMat.color.set(preset.grid);
    gridMat.opacity = 0.12 + k * 0.5;
    gridMat.transparent = true;
    grid.visible = showGrid;
    glowMat.color.set(preset.spot);
    glowMat.opacity = 0.04 + k * 0.14;
    coneMat.color.set(preset.spot);
    coneMat.opacity = 0.02 + k * 0.12;
    hemi.color.set(preset.sky[1]);
    rimLight.color.set(preset.spot);

    currentModel = model;
    const modelKey = `${model.source}|${model.url}|${model.uploadId}`;
    if (modelKey !== lastModelKey) {
      lastModelKey = modelKey;
      applyModel(model);
    } else {
      // Same GLB: just move/resize it, no reload.
      applyModelTransform();
    }
  };

  const fit = () => {
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  fit();
  const ro = new ResizeObserver(fit);
  ro.observe(canvas);

  // The camera stays fixed: any drift would move the stage relative to the
  // character and break the floor/feet alignment this scene exists for.
  let raf = 0;
  let running = true;

  const tick = () => {
    raf = requestAnimationFrame(tick);
    if (!running) return;
    renderer.render(scene, camera);
  };
  tick();

  // Don't burn GPU on a hidden tab.
  const onVisibility = () => {
    running = !document.hidden;
  };
  document.addEventListener("visibilitychange", onVisibility);

  return {
    apply,
    orbit,
    pan,
    zoom,
    resetView,
    worldPerPx,
    pickGizmo,
    axisDrag,
    dispose() {
      modelToken++; // invalidate in-flight model loads
      cancelAnimationFrame(raf);
      document.removeEventListener("visibilitychange", onVisibility);
      ro.disconnect();
      clearModel();
      disposeObject(gizmo);
      grid.geometry.dispose();
      gridMat.dispose();
      floorGlow.geometry.dispose();
      glowMat.dispose();
      cone.geometry.dispose();
      coneMat.dispose();
      guideBody.geometry.dispose();
      guideHead.geometry.dispose();
      guideFeet.geometry.dispose();
      guideMat.dispose();
      guideFeetMat.dispose();
      renderer.dispose();
    },
  };
}

type PlacementPatch = {
  scale?: number;
  offset?: { x: number; y: number; z: number };
  rotation?: { x: number; y: number; z: number };
};

export type TransformMode = "orbit" | "move" | "rotate" | "scale";

type Props = {
  preset: StagePresetId;
  intensity: number;
  showGrid: boolean;
  model: StageModelPrefs;
  /** "background" (default) fills the window behind the avatar. "preview"
   *  fills the nearest positioned parent and supports direct manipulation. */
  variant?: "background" | "preview";
  /** Preview drags report placement patches (scale/offset/rotation). */
  onPlacement?: (patch: PlacementPatch) => void;
  /** What a preview drag does (Blender-style toolbar). Default "move". */
  transformMode?: TransformMode;
  /** Restrict the drag to one axis; null = free. */
  axisConstraint?: "x" | "y" | "z" | null;
};

/** World height visible at the model plane (camera z=4, fov 30). */
const VISIBLE_WORLD_HEIGHT = 2 * 4 * Math.tan((30 * Math.PI) / 360);

/** Companion window aspect (480x750): the reference for auto-fit, so the
 *  editor preview and the real window frame a model identically. */
const REFERENCE_ASPECT = 480 / 750;

const clampScale = (s: number) => Math.min(10, Math.max(0.2, s));

/** Normalize an angle in degrees to (-180, 180]. */
const wrapDeg = (d: number) => ((((d + 180) % 360) + 360) % 360) - 180;

export function Stage3D({
  preset,
  intensity,
  showGrid,
  model,
  variant = "background",
  onPlacement,
  transformMode = "move",
  axisConstraint = null,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const handleRef = useRef<StageHandle | null>(null);
  const dragRef = useRef<{
    kind: "transform" | "orbit" | "pan" | "gizmo";
    gizmoAxis: Axis | null;
    startX: number;
    startY: number;
    scale: number;
    offset: { x: number; y: number; z: number };
    rotation: { x: number; y: number; z: number };
  } | null>(null);
  const isPreview = variant === "preview";

  // Latest props for the native (non-React) wheel listener below.
  const placementRef = useRef(onPlacement);
  placementRef.current = onPlacement;
  const modelRef = useRef(model);
  modelRef.current = model;

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!onPlacement) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    // A left-press on a gizmo arrow starts an axis drag; otherwise right
    // button pans and left button orbits/transforms per the toolbar mode.
    const rect = e.currentTarget.getBoundingClientRect();
    const gizmoAxis =
      e.button === 0
        ? (handleRef.current?.pickGizmo(
            ((e.clientX - rect.left) / rect.width) * 2 - 1,
            -((e.clientY - rect.top) / rect.height) * 2 + 1,
          ) ?? null)
        : null;
    dragRef.current = {
      kind: gizmoAxis
        ? "gizmo"
        : e.button === 2
          ? "pan"
          : transformMode === "orbit"
            ? "orbit"
            : "transform",
      gizmoAxis,
      startX: e.clientX,
      startY: e.clientY,
      scale: model.scale,
      offset: { ...model.offset },
      rotation: { ...model.rotation },
    };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    const handle = handleRef.current;

    // Gizmo axis drag: incremental, so consume the delta and re-anchor.
    if (drag.kind === "gizmo" && drag.gizmoAxis) {
      const axis = drag.gizmoAxis;
      const delta = handle?.axisDrag(axis, dx, dy) ?? 0;
      if (onPlacement && delta !== 0) {
        drag.offset[axis] += delta;
        onPlacement({ offset: { ...drag.offset } });
      }
      drag.startX = e.clientX;
      drag.startY = e.clientY;
      return;
    }

    // Orbit/pan are incremental: consume the delta and re-anchor.
    if (drag.kind === "orbit" || drag.kind === "pan") {
      if (drag.kind === "orbit") handle?.orbit(dx, dy);
      else handle?.pan(dx, dy);
      drag.startX = e.clientX;
      drag.startY = e.clientY;
      return;
    }

    if (!onPlacement) return;
    if (transformMode === "scale") {
      // Drag up to grow, down to shrink.
      onPlacement({ scale: clampScale(drag.scale * Math.exp(-dy * 0.005)) });
      return;
    }

    if (transformMode === "rotate" || (transformMode === "move" && e.shiftKey)) {
      const rotation = { ...drag.rotation };
      if (axisConstraint === "x") rotation.x = wrapDeg(drag.rotation.x + dy * 0.5);
      else if (axisConstraint === "z") rotation.z = wrapDeg(drag.rotation.z + dx * 0.5);
      else rotation.y = wrapDeg(drag.rotation.y + dx * 0.5);
      onPlacement({ rotation });
      return;
    }

    // Move: 2D drag maps to X/Y; a Z lock maps vertical drag to depth.
    const worldPerPx =
      handle?.worldPerPx() ?? VISIBLE_WORLD_HEIGHT / (e.currentTarget.clientHeight || 1);
    const offset = { ...drag.offset };
    if (!axisConstraint || axisConstraint === "x") offset.x = drag.offset.x + dx * worldPerPx;
    if (axisConstraint === "z") offset.z = drag.offset.z - dy * worldPerPx;
    else if (!axisConstraint || axisConstraint === "y") offset.y = drag.offset.y - dy * worldPerPx;
    onPlacement({ offset });
  };

  const endDrag = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  // Wheel zooms the viewport, or resizes the model in Scale mode. Native
  // listener because React's wheel handler is passive (preventDefault would
  // be ignored and the card would scroll).
  useEffect(() => {
    if (!isPreview) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (transformMode === "scale") {
        const place = placementRef.current;
        if (!place) return;
        const factor = e.deltaY < 0 ? 1.08 : 1 / 1.08;
        place({
          scale: Math.round(clampScale(modelRef.current.scale * factor) * 100) / 100,
        });
      } else {
        handleRef.current?.zoom(e.deltaY);
      }
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [isPreview, transformMode]);
  const configRef = useRef<StageConfig>({
    preset: STAGE_PRESETS[preset],
    intensity,
    showGrid,
    model,
  });
  configRef.current = { preset: STAGE_PRESETS[preset], intensity, showGrid, model };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let disposed = false;
    void import("three")
      .then((THREE) => {
        if (disposed) return;
        const handle = createStage(THREE, canvas, {
          characterGuide: isPreview,
          gizmo: isPreview,
        });
        handle.apply(configRef.current);
        handleRef.current = handle;
      })
      .catch((e) => console.warn("3D stage failed to load:", e));

    return () => {
      disposed = true;
      handleRef.current?.dispose();
      handleRef.current = null;
    };
  }, []);

  // Preset/intensity/grid/model changes update the live scene instead of
  // rebuilding it (the model reloads only when its source actually changes).
  useEffect(() => {
    handleRef.current?.apply(configRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    preset,
    intensity,
    showGrid,
    model.source,
    model.url,
    model.uploadId,
    model.scale,
    model.offset.x,
    model.offset.y,
    model.offset.z,
    model.rotation.x,
    model.rotation.y,
    model.rotation.z,
  ]);

  return (
    <div
      aria-hidden
      style={{
        position: isPreview ? "absolute" : "fixed",
        inset: 0,
        pointerEvents: isPreview ? "auto" : "none",
        cursor: isPreview && onPlacement ? "grab" : undefined,
        touchAction: isPreview ? "none" : undefined,
        overflow: "hidden",
        background: stageCss(STAGE_PRESETS[preset]),
      }}
    >
      <canvas
        ref={canvasRef}
        onPointerDown={isPreview ? onPointerDown : undefined}
        onPointerMove={isPreview ? onPointerMove : undefined}
        onPointerUp={isPreview ? endDrag : undefined}
        onPointerCancel={isPreview ? endDrag : undefined}
        // Right-drag pans the view; keep the browser menu out of the way.
        onContextMenu={isPreview ? (e) => e.preventDefault() : undefined}
        // Blender's Home: restore the matched camera.
        onDoubleClick={isPreview ? () => handleRef.current?.resetView() : undefined}
        style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }}
      />
    </div>
  );
}
