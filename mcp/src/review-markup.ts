// Embedded only in review pages. These run in the browser, independently of the Worker.
export const marksCSS = String.raw`
.mark-tools { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; font-size: 13px; line-height: 1.3; }
.mark-tools [hidden], .mark-layer[hidden], .mark-selection[hidden] { display: none !important; }
.mark-tools button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; font-size: 13px;
  font-weight: 550; padding: 5px 9px; height: 33px; border-radius: 7px; white-space: nowrap; }
.mark-tools button:hover:not(:disabled) { border-color: var(--accent); }
.mark-tools button:disabled { opacity: .45; cursor: default; }
.mark-tools button[aria-pressed=true] { background: color-mix(in srgb, var(--accent) 16%, var(--panel)); border-color: var(--accent); color: var(--accent); }
.mark-tools button[data-tool][aria-pressed=true] { color: #ff7381; border-color: #ff7381; background: #ff52631c; }
.mark-tools svg { width: 16px; height: 16px; pointer-events: none; }
.mark-tools .mark-icon { padding: 5px; width: 33px; }
.mark-tools .mark-info { font-variant-numeric: tabular-nums; color: var(--mark-muted); font-size: 12px; margin-left: 4px; }
.mark-tools .mark-info:empty { display: none; }
.mark-layer { display: block; position: absolute; z-index: 3; pointer-events: none; }
.mark-layer.drawing { cursor: crosshair; pointer-events: auto; touch-action: none; user-select: none; -webkit-touch-callout: none; }
.mark-selection { position: absolute; top: 1px; bottom: 2px; z-index: 4; pointer-events: none;
  border-block: 2px solid var(--accent); background: color-mix(in srgb, var(--accent) 22%, transparent); }
.mark-edge { pointer-events: auto; position: absolute; top: -3px; bottom: -3px; width: 18px; min-height: 22px;
  touch-action: none; cursor: ew-resize; display: grid; place-items: center; outline-offset: 1px; }
.mark-edge:first-child { right: 100%; margin-right: -4px; }
.mark-edge:last-child { left: 100%; margin-left: -4px; }
.mark-edge::before { content: ""; width: 8px; height: 100%; border-radius: 3px; background: var(--accent); box-shadow: 0 0 0 1px #0007; }
.mark-edge::after { content: ""; position: absolute; height: 12px; width: 2px; border-radius: 2px; background: #18181b; }
.mark-edge:focus-visible { outline: 2px solid white; }
.mark-edge[aria-disabled=true] { cursor: default; pointer-events: none; }
.mark-edge[aria-disabled=true]::before { background: #ff7381; }
@media (pointer: coarse) {
  .mark-tools button { height: 38px; }
  .mark-tools .mark-icon { width: 38px; }
  .mark-edge { width: 24px; }
  .mark-edge:first-child { margin-right: -7px; }
  .mark-edge:last-child { margin-left: -7px; }
}
`;

export const marksJS = String.raw`
// Store strokes as polylines in picture coordinates (0..1). Resize, fullscreen and the
// JPEG export all use the same paths. The black bars around a video are never drawable.
function paintDrawing(ctx, drawing) {
  const { width, height } = ctx.canvas;
  const weight = Math.max(2, Math.min(width, height) / 108);
  ctx.save();
  ctx.lineJoin = ctx.lineCap = "round";
  for (const [color, size] of [["#15151c", weight * 1.65], ["#ff465d", weight]]) {
    ctx.strokeStyle = color;
    ctx.lineWidth = size;
    ctx.beginPath();
    for (const stroke of drawing) {
      ctx.moveTo(stroke[0][0] * width, stroke[0][1] * height);
      for (const [x, y] of stroke) ctx.lineTo(x * width, y * height);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function rangeTime(t) {
  const cs = Math.round(t * 100);
  return Math.floor(cs / 6000) + ":" + String(Math.floor(cs / 100) % 60).padStart(2, "0") + "." + String(cs % 100).padStart(2, "0");
}
const rangeLabel = (t, end) => rangeTime(t) + "–" + rangeTime(end);

function videoMarks({video, track, tools, input, discard, fps, changed, notice}) {
  const layer = document.createElement("canvas");
  layer.className = "mark-layer";
  layer.setAttribute("aria-label", "Draw on the paused frame");
  layer.hidden = true;
  video.parentElement.appendChild(layer);
  const span = document.createElement("div");
  span.className = "mark-selection";
  span.hidden = true;
  track.appendChild(span);
  const edges = ["start", "end"].map((edge) => {
    const el = document.createElement("span");
    el.className = "mark-edge";
    el.tabIndex = 0;
    el.dataset.edge = edge;
    el.setAttribute("role", "slider");
    el.setAttribute("aria-label", "Range " + edge);
    span.appendChild(el);
    return el;
  });

  const button = (label, path, title, iconOnly = false) => {
    const b = document.createElement("button");
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-label", label);
    if (iconOnly) b.className = "mark-icon";
    b.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + path + '"/></svg>';
    if (!iconOnly) b.append(label);
    tools.appendChild(b);
    return b;
  };
  const pen = button("Draw", "M3 21l5-1L21 7l-4-4L4 16z M14 6l4 4", "Draw freehand (D)");
  const circle = button("Circle", "M21 12a9 8 0 1 1-18 0 9 8 0 1 1 18 0", "Circle an area", true);
  const arrow = button("Arrow", "M4 20L20 4M7 4h13v13", "Draw an arrow", true);
  const undo = button("Undo stroke", "M9 4L3 10l6 6M3 10h11a7 7 0 0 1 7 7v3", "Undo the last stroke", true);
  const erase = button("Clear drawing", "M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7", "Clear this drawing", true);
  const range = button("Range", "M7 4H3v16h4M17 4h4v16h-4M7 12h10", "Select a range (I and O, or Shift + drag the timeline)");
  const preview = button("Preview range", "M6 4l13 8-13 8z", "Play just this range", true);
  const info = document.createElement("span");
  info.className = "mark-info";
  info.setAttribute("role", "status");
  tools.appendChild(info);

  let start = null, end = null, drawing = [], tool = null, stroke = null, drag = null, selected = null;
  let busy = false, playingTo = null, painted = null;
  const step = 1 / fps;
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const ready = () => Number.isFinite(video.duration) && video.duration > 0 && video.videoWidth;
  const time = () => start ?? video.currentTime;
  const hasMarks = () => end !== null || drawing.length > 0;
  const pending = () => hasMarks() || !!input.value.trim();
  const snapshot = () => ({ t: time(), ...(end !== null && {end}), ...(drawing.length && {drawing: drawing.slice()}) });
  // A seek of less than half a frame can still cross a cut.
  const at = (t) => Math.abs(t - video.currentTime) < 0.0005;
  const pick = (t) => {
    video.pause();
    if (ready() && Math.abs(video.currentTime - t) > 0.0001) video.currentTime = t;
  };
  // On small screens, a note or the toolbar can still be visible when the picture is not.
  function revealPicture() {
    const rect = video.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > innerHeight) video.scrollIntoView({block: "start"});
  }
  function fitLayer() {
    if (!ready() || !video.clientWidth || !video.clientHeight) return;
    const scale = Math.min(video.clientWidth / video.videoWidth, video.clientHeight / video.videoHeight);
    const w = video.videoWidth * scale, h = video.videoHeight * scale;
    layer.style.width = w + "px";
    layer.style.height = h + "px";
    layer.style.left = (video.offsetLeft + (video.clientWidth - w) / 2) + "px";
    layer.style.top = (video.offsetTop + (video.clientHeight - h) / 2) + "px";
    const ratio = Math.min(2 * scale, 1920 / Math.max(video.videoWidth, video.videoHeight));
    layer.width = Math.round(video.videoWidth * ratio);
    layer.height = Math.round(video.videoHeight * ratio);
    painted = null;
    paint();
  }
  function paint() {
    const visible = selected && at(selected.t) ? selected.drawing : at(time()) ? drawing : null;
    layer.hidden = !video.paused || (!tool && !visible?.length) || !ready();
    layer.classList.toggle("drawing", Boolean(tool && !busy));
    if (layer.hidden || (!stroke && painted === visible)) return;
    const ctx = layer.getContext("2d");
    ctx.clearRect(0, 0, layer.width, layer.height);
    paintDrawing(ctx, stroke ? drawing.concat([stroke.points]) : visible || []);
    painted = stroke ? null : visible;
  }
  new ResizeObserver(fitLayer).observe(video);
  function sync() {
    const hasDraft = pending();
    if (!hasDraft && !tool && !stroke) start = null;
    discard.hidden = !hasDraft;
    discard.disabled = busy;
    for (const b of [pen, circle, arrow, range, preview]) b.disabled = busy || !ready();
    for (const b of [pen, circle, arrow]) b.setAttribute("aria-pressed", String(tool === b.dataset.tool));
    undo.hidden = erase.hidden = !drawing.length && !tool;
    undo.disabled = erase.disabled = busy || !drawing.length;
    range.setAttribute("aria-pressed", String(end !== null));
    preview.hidden = span.hidden = end === null;
    if (end !== null && ready()) {
      span.style.left = (100 * start / video.duration) + "%";
      span.style.width = (100 * (end - start) / video.duration) + "%";
      edges.forEach((el, i) => {
        const value = i ? end : start;
        el.setAttribute("aria-valuetext", rangeTime(value));
        el.setAttribute("aria-valuenow", String(value));
        el.setAttribute("aria-valuemin", String(i ? Math.min(start + step, video.duration) : 0));
        el.setAttribute("aria-valuemax", String(i ? video.duration : Math.max(0, end - step)));
        el.setAttribute("aria-disabled", String(busy || (!i && !!drawing.length)));
      });
    }
    info.textContent = end !== null ? rangeLabel(start, end) + (drawing.length ? " · Drawing at start" : " · Drag edges")
      : tool ? "Draw on the picture · Esc to finish" : drawing.length ? "Drawing at " + rangeTime(start) : "";
    paint();
  }
  const update = () => { sync(); changed(); };
  function selectTool(next) {
    if (busy || stroke || !ready()) return;
    selected = null;
    tool = next === tool ? null : next;
    if (tool) { start = time(); pick(start); }
    update();
    if (tool) revealPicture();
  }
  for (const [b, name] of [[pen, "pen"], [circle, "circle"], [arrow, "arrow"]]) {
    b.dataset.tool = name;
    b.onclick = () => selectTool(name);
  }
  undo.onclick = () => { drawing = drawing.slice(0, -1); selected = null; pick(start); update(); };
  erase.onclick = () => { drawing = []; selected = null; tool = null; update(); };
  const unit = (n) => Math.round(clamp(n, 0, 1) * 10000) / 10000;
  const point = (e) => {
    const r = layer.getBoundingClientRect();
    return [unit((e.clientX - r.left) / r.width), unit((e.clientY - r.top) / r.height)];
  };
  function shape([x, y], [u, v]) {
    if (tool === "circle") {
      return Array.from({length: 65}, (_, i) => {
        const angle = i * Math.PI / 32;
        return [unit((x + u + (u - x) * Math.cos(angle)) / 2), unit((y + v + (v - y) * Math.sin(angle)) / 2)];
      });
    }
    const w = layer.width, h = layer.height;
    const dx = (x - u) * w, dy = (y - v) * h, angle = Math.atan2(dy, dx);
    const size = Math.min(Math.hypot(dx, dy) * 0.4, Math.min(w, h) * 0.065);
    const wing = (a) => [unit(u + size * Math.cos(a) / w), unit(v + size * Math.sin(a) / h)];
    return [[x, y], [u, v], wing(angle - 0.54), [u, v], wing(angle + 0.54)];
  }
  layer.onpointerdown = (e) => {
    if (busy || !tool || stroke || e.button !== 0 || !video.paused || video.seeking) return;
    if (drawing.length >= 32) return notice("This drawing has 32 strokes. Add the note or undo a stroke.");
    e.preventDefault();
    layer.setPointerCapture(e.pointerId);
    stroke = {id: e.pointerId, origin: point(e), points: [point(e)]};
  };
  layer.onpointermove = (e) => {
    if (!stroke || e.pointerId !== stroke.id) return;
    if (tool === "pen") {
      const p = point(e), last = stroke.points[stroke.points.length - 1];
      if (p[0] === last[0] && p[1] === last[1]) return;
      if (stroke.points.length >= 512) stroke.points = stroke.points.filter((_, i) => !(i % 2));
      stroke.points.push(p);
    } else stroke.points = shape(stroke.origin, point(e));
    paint();
  };
  layer.onpointerup = (e) => {
    if (!stroke || stroke.id !== e.pointerId) return;
    layer.onpointermove(e);
    const path = stroke.points;
    if (path.length === 1) path.push(path[0]);
    stroke = null;
    const next = drawing.concat([path]);
    let length = 0;
    for (const line of next) {
      for (let i = 1; i < line.length; i++) length += Math.hypot(line[i][0] - line[i-1][0], line[i][1] - line[i-1][1]);
    }
    if (next.reduce((n, line) => n + line.length, 0) > 4096 || length > 128) {
      notice("This drawing is full. Undo a stroke or add another note.");
    } else drawing = next;
    update();
  };
  layer.onlostpointercapture = layer.onpointercancel = (e) => {
    if (stroke?.id === e.pointerId) { stroke = null; paint(); }
  };

  // The drawing belongs to the first frame. Never slide it to another shot when a range changes.
  function interval(a, b, seekEnd = false) {
    if (busy || stroke || !ready()) return;
    const d = video.duration, min = Math.min(step, d);
    if (drawing.length && Math.abs(a - start) > 0.0001) {
      notice("Clear the drawing before moving the start frame.");
      return;
    }
    if (drawing.length && start > d - min) {
      notice("There’s no room after this frame. Clear the drawing to pick an earlier start.");
      return;
    }
    selected = tool = null;
    start = drawing.length ? start : clamp(a, 0, d - min);
    end = clamp(b, start + min, d);
    pick(seekEnd ? end : start);
    update();
  }
  function moveEdge(edge, t) {
    if (edge === "start") interval(Math.min(t, end - step), end);
    else interval(start, t, true);
  }
  range.onclick = () => {
    if (end === null) interval(time(), time() + 2);
    else { end = null; pick(start); update(); }
  };
  for (const el of edges) el.onkeydown = (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.stopPropagation(); e.preventDefault();
    const t = el === edges[0] ? start : end;
    moveEdge(el.dataset.edge, t + (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 1 : step));
  };
  function pos(e) {
    const r = track.getBoundingClientRect();
    return (e.clientX - r.left) / r.width * video.duration;
  }
  track.addEventListener("pointerdown", (e) => {
    const edge = e.target.dataset.edge;
    // Everywhere except the handles, leave unmodified clicks and drags to the player's scrubber.
    if ((!edge && !e.shiftKey) || e.button !== 0 || !ready() || busy || drag || stroke) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (drawing.length && edge === "start") return notice("Clear the drawing before moving its frame.");
    drag = {id: e.pointerId, edge, from: pos(e), start, end, t: video.currentTime};
    track.setPointerCapture(e.pointerId);
    video.pause();
    if (!edge && !drawing.length) interval(drag.from, drag.from + step);
    else if (!edge) moveEdge("end", drag.from);
  }, true);
  track.addEventListener("pointermove", (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    e.stopImmediatePropagation();
    const t = pos(e);
    // Measure travel from the grab point, even if the handle extends beyond the track.
    if (drag.edge) moveEdge(drag.edge, drag[drag.edge] + t - drag.from);
    else if (drawing.length) moveEdge("end", t);
    else interval(Math.min(drag.from, t), Math.max(drag.from, t));
  }, true);
  track.addEventListener("pointerup", (e) => {
    if (drag?.id !== e.pointerId) return;
    drag = null;
    if (end !== null) pick(start);
  });
  function cancelDrag(e) {
    if (drag?.id !== e.pointerId) return;
    start = drag.start; end = drag.end;
    pick(drag.t); drag = null; update();
  }
  track.addEventListener("pointercancel", cancelDrag);
  track.addEventListener("lostpointercapture", cancelDrag);

  function playRange(a, b) {
    if (!ready() || busy || stroke) return;
    tool = null;
    pick(a);
    const target = { end: Math.min(b, video.duration), last: a };
    playingTo = target;
    sync();
    revealPicture();
    const stop = () => {
      if (playingTo !== target) return;
      // Also stop if a looping player has already wrapped past the file's end.
      if (video.currentTime >= target.end || video.currentTime < target.last - step) {
        playingTo = null;
        video.pause();
        video.currentTime = target.end;
      } else if (!video.paused) {
        target.last = video.currentTime;
        requestAnimationFrame(stop);
      }
    };
    video.play().then(stop).catch(() => { if (playingTo === target) playingTo = null; });
  }
  preview.onclick = () => playRange(start, end);
  function key(k) {
    if (busy || !ready()) return false;
    if (k === "d") selectTool("pen");
    else if (k === "Escape" && tool) selectTool(null);
    else if (k === "i") interval(video.currentTime, end > video.currentTime ? end : video.currentTime + 2);
    else if (k === "o") {
      if (video.currentTime <= (start ?? 0)) notice("Move past the start of the range to set its end.");
      else interval(start ?? 0, video.currentTime, true);
    }
    else return false;
    return true;
  }
  function restore(draft) {
    drag = stroke = tool = selected = playingTo = null;
    start = draft?.t ?? null;
    end = draft?.end ?? null;
    drawing = draft?.drawing || [];
    sync();
  }
  discard.onclick = () => {
    input.value = "";
    restore(null);
    input.dispatchEvent(new Event("input"));
  };
  function show(mark, reveal = true) {
    if (!ready()) return;
    selected = mark;
    tool = null;
    pick(mark.t);
    sync();
    if (reveal) revealPicture();
  }
  video.addEventListener("loadedmetadata", () => {
    if (start !== null) pick(start);
    fitLayer(); sync();
  });
  video.addEventListener("play", () => { tool = stroke = selected = null; sync(); });
  video.addEventListener("pause", () => { if (video.paused) playingTo = null; paint(); });
  video.addEventListener("seeking", () => {
    if (tool && !at(start)) { tool = stroke = null; sync(); }
    paint();
  });
  video.addEventListener("seeked", paint);
  input.addEventListener("focus", () => {
    video.pause();
    if (tool) { tool = null; sync(); }
  });
  input.addEventListener("input", () => {
    selected = null;
    if (input.value.trim() && start === null) start = video.currentTime;
    update();
  });
  sync();
  return {
    snapshot, pending, key, show, playRange, restore,
    isDrawing: () => !!tool || !layer.hidden,
    isActive: () => !!drag || !!stroke,
    lock(value) { busy = value; sync(); },
    forget(mark) { if (!mark || mark === selected) { selected = null; paint(); } },
  };
}
`;
