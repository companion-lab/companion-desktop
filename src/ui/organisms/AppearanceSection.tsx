// Settings > Appearance: the browser-mode stage/background shown behind the
// companion. Every control writes the whole BackgroundPrefs object upstream
// (SettingsPage persists + broadcasts it); the main window repaints live.

import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { SectionCard } from "../molecules/SectionCard";
import {
  DEFAULT_BACKGROUND_PREFS,
  STAGE_BASE_BACKGROUND,
  type BackgroundMode,
  type BackgroundPrefs,
  type ImageFit,
} from "../../background-prefs";
import {
  backgroundImageUrl,
  deleteBackgroundImage,
  deleteBackgroundModel,
  putBackgroundImage,
  putBackgroundModel,
} from "../../background-images";
import {
  STAGE_PRESET_LIST,
  STAGE_PRESETS,
  stageCss,
} from "../stage3d/stage-presets";
import { Stage3D, type TransformMode } from "../stage3d/Stage3D";

const MODES: { value: BackgroundMode; label: string }[] = [
  { value: "none", label: "None" },
  { value: "solid", label: "Solid" },
  { value: "gradient", label: "Gradient" },
  { value: "image", label: "Image" },
  { value: "stage3d", label: "3D Stage" },
];

const FITS: { value: ImageFit; label: string }[] = [
  { value: "cover", label: "Cover" },
  { value: "contain", label: "Contain" },
  { value: "tile", label: "Tile" },
];

const AXES = ["x", "y", "z"] as const;

const TRANSFORM_MODES: { id: TransformMode; label: string }[] = [
  { id: "orbit", label: "Orbit" },
  { id: "move", label: "Move" },
  { id: "rotate", label: "Rotate" },
  { id: "scale", label: "Scale" },
];

/** Filled-track range look used elsewhere in settings. */
function rangeFill(value: number, min: number, max: number): CSSProperties {
  const pct =
    max > min
      ? ((Math.min(Math.max(value, min), max) - min) / (max - min)) * 100
      : 0;
  return { "--fill": `${pct}%` } as CSSProperties;
}

const fmtNumber = (n: number) => String(Math.round(n * 100) / 100);

type NumberFieldProps = {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
};

/** Compact numeric input paired with a slider: type exact values, keep the
 *  slider for coarse moves. The draft is local while focused so intermediate
 *  text ("1.", "-") isn't clobbered by the round-trip through prefs. */
function NumberField({ value, min, max, step, onChange }: NumberFieldProps) {
  const [draft, setDraft] = useState(fmtNumber(value));
  const editing = useRef(false);
  useEffect(() => {
    if (!editing.current) setDraft(fmtNumber(value));
  }, [value]);
  return (
    <input
      type="number"
      className="st-number"
      min={min}
      max={max}
      step={step}
      value={draft}
      onFocus={() => {
        editing.current = true;
      }}
      onBlur={() => {
        editing.current = false;
        setDraft(fmtNumber(value));
      }}
      onChange={(e) => {
        setDraft(e.target.value);
        const n = parseFloat(e.target.value);
        if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, n)));
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
      }}
    />
  );
}

type Props = {
  bgPrefs: BackgroundPrefs;
  onChange: (prefs: BackgroundPrefs) => void;
};

/**
 * Browser-mode background editor. Registered as the `appearance.background`
 * section only when running in a browser (see plugins/builtin.tsx); the
 * desktop window stays transparent instead.
 */
export function AppearanceSection({ bgPrefs, onChange }: Props) {
  const fileRef = useRef<HTMLInputElement>(null);
  const modelFileRef = useRef<HTMLInputElement>(null);
  const [uploadPreview, setUploadPreview] = useState<string | null>(null);
  // Blender-style transform state for the preview viewport.
  const [transformMode, setTransformMode] = useState<TransformMode>("orbit");
  const [axis, setAxis] = useState<"x" | "y" | "z" | null>(null);

  const onPreviewKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLSelectElement
    ) {
      return;
    }
    const k = e.key.toLowerCase();
    if (k === "o") setTransformMode("orbit");
    else if (k === "g") setTransformMode("move");
    else if (k === "r") setTransformMode("rotate");
    else if (k === "s") setTransformMode("scale");
    else if (k === "x" || k === "y" || k === "z") {
      setAxis((prev) => (prev === k ? null : k));
    } else if (k === "escape") setAxis(null);
    else return;
    e.preventDefault();
  };

  const set = (patch: Partial<BackgroundPrefs>) =>
    onChange({ ...bgPrefs, ...patch });
  const setGradient = (patch: Partial<BackgroundPrefs["gradient"]>) =>
    set({ gradient: { ...bgPrefs.gradient, ...patch } });
  const setImage = (patch: Partial<BackgroundPrefs["image"]>) =>
    set({ image: { ...bgPrefs.image, ...patch } });
  const setStage = (patch: Partial<BackgroundPrefs["stage3d"]>) =>
    set({ stage3d: { ...bgPrefs.stage3d, ...patch } });

  const stageModel = bgPrefs.stage3d.model;
  const setModel = (patch: Partial<BackgroundPrefs["stage3d"]["model"]>) =>
    setStage({ model: { ...stageModel, ...patch } });
  const setModelAxis = (axis: (typeof AXES)[number], value: number) => {
    const offset = { ...stageModel.offset };
    offset[axis] = value;
    setModel({ offset });
  };
  const setModelRotation = (axis: (typeof AXES)[number], value: number) => {
    const rotation = { ...stageModel.rotation };
    rotation[axis] = value;
    setModel({ rotation });
  };

  // Preview an uploaded image (stored as a blob in IndexedDB).
  const uploadId = bgPrefs.image.uploadId;
  const wantsUpload =
    bgPrefs.mode === "image" && bgPrefs.image.source === "upload" && !!uploadId;
  useEffect(() => {
    if (!wantsUpload || !uploadId) {
      setUploadPreview(null);
      return;
    }
    let alive = true;
    let url: string | null = null;
    void backgroundImageUrl(uploadId).then((u) => {
      if (!alive) {
        if (u) URL.revokeObjectURL(u);
        return;
      }
      url = u;
      setUploadPreview(u);
    });
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [wantsUpload, uploadId]);

  const onUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      const id = await putBackgroundImage(file);
      const old = bgPrefs.image.uploadId;
      setImage({ source: "upload", uploadId: id });
      if (old && old !== id) void deleteBackgroundImage(old);
    } catch (e) {
      console.warn("background upload failed:", e);
    }
  };

  const removeUpload = () => {
    const old = bgPrefs.image.uploadId;
    setImage({ source: "url", uploadId: null });
    if (old) void deleteBackgroundImage(old);
  };

  const onModelUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      const id = await putBackgroundModel(file);
      const old = bgPrefs.stage3d.model.uploadId;
      setStage({
        model: { ...bgPrefs.stage3d.model, source: "upload", uploadId: id },
      });
      if (old && old !== id) void deleteBackgroundModel(old);
    } catch (e) {
      console.warn("stage model upload failed:", e);
    }
  };

  const removeModel = () => {
    const old = bgPrefs.stage3d.model.uploadId;
    setStage({
      model: { ...bgPrefs.stage3d.model, source: "none", uploadId: null },
    });
    if (old) void deleteBackgroundModel(old);
  };

  const resetDefaults = () =>
    onChange({
      ...DEFAULT_BACKGROUND_PREFS,
      gradient: { ...DEFAULT_BACKGROUND_PREFS.gradient },
      image: { ...DEFAULT_BACKGROUND_PREFS.image },
      stage3d: { ...DEFAULT_BACKGROUND_PREFS.stage3d },
    });

  const previewStyle: CSSProperties = (() => {
    switch (bgPrefs.mode) {
      case "solid":
        return { background: bgPrefs.solid };
      case "gradient":
        return {
          background: `linear-gradient(${bgPrefs.gradient.angle}deg, ${bgPrefs.gradient.from}, ${bgPrefs.gradient.to})`,
        };
      case "image": {
        const src =
          bgPrefs.image.source === "upload"
            ? uploadPreview
            : bgPrefs.image.url.trim() || null;
        return src
          ? {
              backgroundImage: `url(${JSON.stringify(src)})`,
              backgroundSize:
                bgPrefs.image.fit === "tile" ? "auto" : bgPrefs.image.fit,
              backgroundRepeat:
                bgPrefs.image.fit === "tile" ? "repeat" : "no-repeat",
            }
          : { background: STAGE_BASE_BACKGROUND };
      }
      case "stage3d":
        return { background: stageCss(STAGE_PRESETS[bgPrefs.stage3d.preset]) };
      default:
        return { background: "#ffffff" };
    }
  })();

  return (
    <SectionCard title="Background" badge="Browser">
      {/* The 3D mode renders its own interactive preview below instead. */}
      {bgPrefs.mode !== "stage3d" && (
        <div className="st-bg-preview" style={previewStyle} aria-hidden />
      )}

      <label className="st-field">
        <span className="st-field-label">
          <span>Mode</span>
        </span>
        <div className="preset-bar" role="group" aria-label="Background mode">
          {MODES.map((m) => (
            <button
              key={m.value}
              type="button"
              onClick={() => set({ mode: m.value })}
              className={`preset-btn ${bgPrefs.mode === m.value ? "preset-btn-active" : ""}`}
            >
              {m.label}
            </button>
          ))}
        </div>
        <span className="st-field-hint">
          Shown behind the companion in the browser version. The desktop window
          stays transparent over your desktop.
        </span>
      </label>

      {bgPrefs.mode === "solid" && (
        <label className="st-field">
          <span className="st-field-label">
            <span>Color</span>
            <span className="st-field-value">{bgPrefs.solid}</span>
          </span>
          <div className="st-color-row">
            <input
              type="color"
              className="st-color"
              value={bgPrefs.solid}
              onChange={(e) => set({ solid: e.target.value })}
            />
          </div>
        </label>
      )}

      {bgPrefs.mode === "gradient" && (
        <label className="st-field">
          <span className="st-field-label">
            <span>Gradient</span>
            <span className="st-field-value">{bgPrefs.gradient.angle}°</span>
          </span>
          <div className="st-color-row">
            <input
              type="color"
              className="st-color"
              value={bgPrefs.gradient.from}
              onChange={(e) => setGradient({ from: e.target.value })}
            />
            <input
              type="color"
              className="st-color"
              value={bgPrefs.gradient.to}
              onChange={(e) => setGradient({ to: e.target.value })}
            />
          </div>
          <input
            type="range"
            min={0}
            max={360}
            value={bgPrefs.gradient.angle}
            style={rangeFill(bgPrefs.gradient.angle, 0, 360)}
            onChange={(e) => setGradient({ angle: Number(e.target.value) })}
          />
          <span className="st-field-hint">
            Two colors blended at the chosen angle.
          </span>
        </label>
      )}

      {bgPrefs.mode === "image" && (
        <>
          <label className="st-field">
            <span className="st-field-label">
              <span>Image URL</span>
            </span>
            <input
              type="text"
              placeholder="https://example.com/stage.jpg"
              value={bgPrefs.image.url}
              onChange={(e) => setImage({ url: e.target.value, source: "url" })}
            />
          </label>

          <label className="st-field">
            <span className="st-field-label">
              <span>Or upload a file</span>
            </span>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => {
                void onUpload(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            <div className="st-bg-actions">
              <button
                type="button"
                className="preset-btn"
                onClick={() => fileRef.current?.click()}
              >
                Choose image…
              </button>
              {bgPrefs.image.source === "upload" && bgPrefs.image.uploadId && (
                <>
                  <span className="st-field-hint">Using uploaded image</span>
                  <button
                    type="button"
                    className="preset-btn"
                    onClick={removeUpload}
                  >
                    Remove
                  </button>
                </>
              )}
            </div>
          </label>

          <label className="st-field">
            <span className="st-field-label">
              <span>Fit</span>
            </span>
            <select
              value={bgPrefs.image.fit}
              onChange={(e) => setImage({ fit: e.target.value as ImageFit })}
            >
              {FITS.map((f) => (
                <option key={f.value} value={f.value}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>

          <label className="st-field">
            <span className="st-field-label">
              <span>Blur</span>
              <span className="st-field-value">{bgPrefs.image.blur}px</span>
            </span>
            <input
              type="range"
              min={0}
              max={24}
              value={bgPrefs.image.blur}
              style={rangeFill(bgPrefs.image.blur, 0, 24)}
              onChange={(e) => setImage({ blur: Number(e.target.value) })}
            />
          </label>

          <label className="st-field">
            <span className="st-field-label">
              <span>Dim</span>
              <span className="st-field-value">{bgPrefs.image.dim}%</span>
            </span>
            <input
              type="range"
              min={0}
              max={90}
              value={bgPrefs.image.dim}
              style={rangeFill(bgPrefs.image.dim, 0, 90)}
              onChange={(e) => setImage({ dim: Number(e.target.value) })}
            />
          </label>
        </>
      )}

      {bgPrefs.mode === "stage3d" && (
        <>
          <div
            className="st-transform-bar"
            role="group"
            aria-label="Transform mode"
          >
            {TRANSFORM_MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                className={`preset-btn ${transformMode === m.id ? "preset-btn-active" : ""}`}
                onClick={() => setTransformMode(m.id)}
              >
                {m.label}
              </button>
            ))}
            {transformMode !== "orbit" && (
              <>
                <span className="st-transform-sep" aria-hidden />
                {AXES.map((a) => (
                  <button
                    key={a}
                    type="button"
                    title={`Constrain to ${a.toUpperCase()}`}
                    className={`preset-btn ${axis === a ? "preset-btn-active" : ""}`}
                    onClick={() => setAxis((prev) => (prev === a ? null : a))}
                  >
                    {a.toUpperCase()}
                  </button>
                ))}
              </>
            )}
          </div>

          <div
            className="st-stage-preview"
            tabIndex={0}
            onPointerDown={(e) => e.currentTarget.focus()}
            onKeyDown={onPreviewKeyDown}
          >
            <Stage3D
              variant="preview"
              preset={bgPrefs.stage3d.preset}
              intensity={bgPrefs.stage3d.intensity}
              showGrid={bgPrefs.stage3d.showGrid}
              model={stageModel}
              transformMode={transformMode}
              axisConstraint={axis}
              onPlacement={(patch) => setModel(patch)}
            />
            <div className="st-stage-hint">
              Orbit: drag · Pan: right-drag · Zoom: scroll · Gizmo: drag
              arrows ·{" "}
              {transformMode === "orbit"
                ? "Transform: pick Move/Rotate/Scale"
                : `${transformMode}: drag · Axis: X/Y/Z`}{" "}
              · Double-click: reset view
            </div>
          </div>
          <span className="st-field-hint">
            The ghost marks where the companion stands. Orbit freely to inspect,
            then use Move/Rotate/Scale to place the model; changes appear live
            in the companion window. The character's own position is under
            Settings → Model → Display.
          </span>

          <label className="st-field">
            <span className="st-field-label">
              <span>Stage preset</span>
            </span>
            <div
              className="preset-bar"
              role="group"
              aria-label="3D stage preset"
            >
              {STAGE_PRESET_LIST.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setStage({ preset: p.id })}
                  className={`preset-btn ${bgPrefs.stage3d.preset === p.id ? "preset-btn-active" : ""}`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </label>

          <label className="st-field">
            <span className="st-field-label">
              <span>Intensity</span>
              <span className="st-field-value">
                {bgPrefs.stage3d.intensity}%
              </span>
            </span>
            <input
              type="range"
              min={0}
              max={100}
              value={bgPrefs.stage3d.intensity}
              style={rangeFill(bgPrefs.stage3d.intensity, 0, 100)}
              onChange={(e) => setStage({ intensity: Number(e.target.value) })}
            />
            <span className="st-field-hint">
              Grid and spotlight strength. The stage is a live Three.js scene;
              it pauses while the tab is hidden.
            </span>
          </label>

          <label className="st-window-toggle">
            <input
              type="checkbox"
              checked={bgPrefs.stage3d.showGrid}
              onChange={(e) => setStage({ showGrid: e.target.checked })}
            />
            <span className="st-window-toggle-text">
              <span className="st-window-toggle-label">Show grid floor</span>
              <span className="st-field-hint">
                The perspective grid under the character.
              </span>
            </span>
          </label>

          <label className="st-field">
            <span className="st-field-label">
              <span>Stage model (.glb)</span>
            </span>
            <input
              type="text"
              placeholder="https://example.com/stage.glb"
              value={bgPrefs.stage3d.model.url}
              onChange={(e) =>
                setStage({
                  model: {
                    ...bgPrefs.stage3d.model,
                    url: e.target.value,
                    source: e.target.value.trim() ? "url" : "none",
                  },
                })
              }
            />
            <span className="st-field-hint">
              Optional GLB scene rendered on the stage, auto-fitted to the
              floor. URL loads are subject to the server's CORS policy.
            </span>
          </label>

          <label className="st-field">
            <span className="st-field-label">
              <span>Or upload a GLB</span>
            </span>
            <input
              ref={modelFileRef}
              type="file"
              accept=".glb,model/gltf-binary"
              hidden
              onChange={(e) => {
                void onModelUpload(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            <div className="st-bg-actions">
              <button
                type="button"
                className="preset-btn"
                onClick={() => modelFileRef.current?.click()}
              >
                Choose GLB…
              </button>
              {bgPrefs.stage3d.model.source === "upload" &&
                bgPrefs.stage3d.model.uploadId && (
                  <>
                    <span className="st-field-hint">Using uploaded GLB</span>
                    <button
                      type="button"
                      className="preset-btn"
                      onClick={removeModel}
                    >
                      Remove
                    </button>
                  </>
                )}
            </div>
          </label>

          {stageModel.source !== "none" && (
            <>
              <details className="st-advanced">
                <summary>Advanced values</summary>
                <label className="st-field">
                  <span className="st-field-label">
                    <span>Model size</span>
                    <span className="st-field-value">
                      {stageModel.scale.toFixed(2)}×
                    </span>
                  </span>
                  <div className="st-range-row">
                    <input
                      type="range"
                      min={0.2}
                      max={50}
                      step={0.01}
                      value={stageModel.scale}
                      style={rangeFill(stageModel.scale, 0.2, 50)}
                      onChange={(e) =>
                        setModel({ scale: Number(e.target.value) })
                      }
                    />
                    <NumberField
                      value={stageModel.scale}
                      min={0.2}
                      max={50}
                      step={0.01}
                      onChange={(v) => setModel({ scale: v })}
                    />
                  </div>
                </label>

                {AXES.map((axis) => (
                  <label className="st-field" key={axis}>
                    <span className="st-field-label">
                      <span>Position {axis.toUpperCase()}</span>
                      <span className="st-field-value">
                        {stageModel.offset[axis].toFixed(1)}
                      </span>
                    </span>
                    <div className="st-range-row">
                      <input
                        type="range"
                        min={-20}
                        max={20}
                        step={0.05}
                        value={stageModel.offset[axis]}
                        style={rangeFill(stageModel.offset[axis], -20, 20)}
                        onChange={(e) =>
                          setModelAxis(axis, Number(e.target.value))
                        }
                      />
                      <NumberField
                        value={stageModel.offset[axis]}
                        min={-20}
                        max={20}
                        step={0.05}
                        onChange={(v) => setModelAxis(axis, v)}
                      />
                    </div>
                  </label>
                ))}

                {AXES.map((axis) => (
                  <label className="st-field" key={`rot-${axis}`}>
                    <span className="st-field-label">
                      <span>Rotation {axis.toUpperCase()}</span>
                      <span className="st-field-value">
                        {stageModel.rotation[axis]}°
                      </span>
                    </span>
                    <div className="st-range-row">
                      <input
                        type="range"
                        min={-180}
                        max={180}
                        step={1}
                        value={stageModel.rotation[axis]}
                        style={rangeFill(stageModel.rotation[axis], -180, 180)}
                        onChange={(e) =>
                          setModelRotation(axis, Number(e.target.value))
                        }
                      />
                      <NumberField
                        value={stageModel.rotation[axis]}
                        min={-180}
                        max={180}
                        step={1}
                        onChange={(v) => setModelRotation(axis, v)}
                      />
                    </div>
                  </label>
                ))}
              </details>

              <div className="st-bg-actions">
                <button
                  type="button"
                  className="preset-btn"
                  onClick={() =>
                    setModel({
                      scale: 1,
                      offset: { x: 0, y: 0, z: 0 },
                      rotation: { x: 0, y: 0, z: 0 },
                    })
                  }
                >
                  Reset placement
                </button>
              </div>
            </>
          )}
        </>
      )}

      <div className="st-bg-actions" style={{ marginTop: 16 }}>
        <button type="button" className="preset-btn" onClick={resetDefaults}>
          Reset to default
        </button>
      </div>
    </SectionCard>
  );
}
