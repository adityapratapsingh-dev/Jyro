/* Composite canvas: camera frame underneath, transparent WebGL canvas on top.
   The result is exposed as a MediaStream so it can be previewed, recorded or
   captured by OBS as a virtual camera. */

export function createCompositor({ video, glCanvas, hudCanvas = null }) {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { alpha: false });
  let width = 0;
  let height = 0;

  function resize(w, h) {
    const nextW = Math.max(2, Math.round(w));
    const nextH = Math.max(2, Math.round(h));
    if (canvas.width !== nextW) canvas.width = nextW;
    if (canvas.height !== nextH) canvas.height = nextH;
    width = canvas.width;
    height = canvas.height;
  }

  function draw({ mirror = true, showVideo = true, videoAlpha = 0.55 } = {}) {
    if (!width || !height) return;
    ctx.fillStyle = "#05070c";
    ctx.fillRect(0, 0, width, height);

    const vw = video?.videoWidth || 0;
    const vh = video?.videoHeight || 0;
    if (showVideo && vw > 0 && vh > 0 && (video.readyState ?? 0) >= 2) {
      const scale = Math.max(width / vw, height / vh); // cover, no letterbox
      const dw = vw * scale;
      const dh = vh * scale;
      ctx.save();
      ctx.globalAlpha = videoAlpha;
      if (mirror) {
        ctx.translate(width, 0);
        ctx.scale(-1, 1);
      }
      ctx.drawImage(video, (width - dw) / 2, (height - dh) / 2, dw, dh);
      ctx.restore();
    }

    // preserveDrawingBuffer is on for snapshots, so the last rendered frame is
    // still readable here right after renderer.render()
    if (glCanvas && glCanvas.width > 0) {
      ctx.drawImage(glCanvas, 0, 0, width, height);
    }
    // The 2D overlay carries the skeleton, callouts, radial menu and telemetry;
    // compositing it here is what keeps the recorded feed identical to screen.
    if (hudCanvas && hudCanvas.width > 0) {
      ctx.drawImage(hudCanvas, 0, 0, width, height);
    }
  }

  function capture(fps = 30) {
    if (!canvas.captureStream) return null;
    return canvas.captureStream(fps);
  }

  return {
    canvas,
    resize,
    draw,
    capture,
    size: () => ({ width, height }),
  };
}
