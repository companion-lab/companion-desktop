// Browser-mode stage/background painted behind everything else in the main
// window. Mounted first in MainWindowLayout so the avatar engine's canvas
// (main.backdrop) and the interaction canvas paint above it.
//
// Renders nothing in the native desktop window: there the app is deliberately
// transparent so the companion floats over the desktop and click-through over
// transparent pixels keeps working.

import { useEffect, useState } from "react";
import {
  backgroundCss,
  isBrowserMode,
  loadBackgroundPrefs,
  STAGE_BASE_BACKGROUND,
  type BackgroundPrefs,
} from "../background-prefs";
import { backgroundImageUrl } from "../background-images";
import { onBackgroundPrefsChanged } from "../events";
import { Stage3D } from "./stage3d/Stage3D";

const layerStyle = {
  position: "fixed",
  inset: 0,
  pointerEvents: "none",
  overflow: "hidden",
} as const;

export function BackgroundLayer() {
  const [prefs, setPrefs] = useState<BackgroundPrefs>(loadBackgroundPrefs);
  const [uploadUrl, setUploadUrl] = useState<string | null>(null);

  // Live updates from the settings window/page.
  useEffect(() => onBackgroundPrefsChanged(setPrefs), []);

  // Resolve the uploaded blob to an object URL while it is in use, and revoke
  // it when the source changes or the layer unmounts.
  const uploadId = prefs.image.uploadId;
  const wantsUpload =
    prefs.mode === "image" && prefs.image.source === "upload" && !!uploadId;
  useEffect(() => {
    if (!wantsUpload || !uploadId) {
      setUploadUrl(null);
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
      setUploadUrl(u);
    });
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [wantsUpload, uploadId]);

  // Keep the document backdrop in sync: "none" really shows the browser's
  // plain canvas, while other modes sit on the stage base so there is no
  // white flash while the 3D chunk or an image loads.
  useEffect(() => {
    const el = document.documentElement;
    // Native: make sure nothing (e.g. the index.html pre-mount paint) leaves an
    // opaque backdrop on the transparent window.
    if (!isBrowserMode()) {
      el.style.background = "";
      return;
    }
    el.style.background = prefs.mode === "none" ? "" : STAGE_BASE_BACKGROUND;
    return () => {
      el.style.background = "";
    };
  }, [prefs.mode]);

  if (!isBrowserMode() || prefs.mode === "none") return null;

  if (prefs.mode === "stage3d") {
    return (
      <Stage3D
        preset={prefs.stage3d.preset}
        intensity={prefs.stage3d.intensity}
        showGrid={prefs.stage3d.showGrid}
        model={prefs.stage3d.model}
      />
    );
  }

  // Solid color / gradient.
  const flat = backgroundCss(prefs);
  if (flat) {
    return <div aria-hidden style={{ ...layerStyle, background: flat }} />;
  }

  // Image (pasted URL or uploaded file).
  const src =
    prefs.image.source === "upload" ? uploadUrl : prefs.image.url.trim() || null;
  const { fit, blur, dim } = prefs.image;
  return (
    <div aria-hidden style={{ ...layerStyle, background: STAGE_BASE_BACKGROUND }}>
      {src && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            backgroundImage: `url(${JSON.stringify(src)})`,
            backgroundSize: fit === "tile" ? "auto" : fit,
            backgroundPosition: "center",
            backgroundRepeat: fit === "tile" ? "repeat" : "no-repeat",
            filter: blur > 0 ? `blur(${blur}px)` : undefined,
            // Blur samples the edges inward; scale up so no vignette shows.
            transform: blur > 0 ? "scale(1.05)" : undefined,
          }}
        />
      )}
      {dim > 0 && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            background: `rgba(0, 0, 0, ${Math.min(dim, 100) / 100})`,
          }}
        />
      )}
    </div>
  );
}
