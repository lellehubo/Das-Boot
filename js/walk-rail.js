// The walk drawn as a vertical line: every stop in the order you pass it, you as
// a pin, and each bus and tram that has reached the walk as a dot where the
// boards put it. Runs still on their way to the walk are listed as times beside
// the stop they will reach first, since there is nowhere on the line to put them.

const ROW = 52; // px between stops

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

/** Pixel offset for a position in metres, stops spaced evenly rather than to scale. */
function yFor(route, pos) {
  const pts = route.points;
  if (pos <= 0) return 0;
  for (let i = 1; i < pts.length; i++) {
    if (pos <= pts[i].pos) {
      const span = pts[i].pos - pts[i - 1].pos;
      const frac = span > 0 ? (pos - pts[i - 1].pos) / span : 1;
      return (i - 1 + frac) * ROW;
    }
  }
  return (pts.length - 1) * ROW;
}

const kind = (mode) => (mode === "TRAM" ? "tram" : "bus");

/** Up to two upcoming runs at one stop, soonest first: "67 08:09 · 1 08:14". */
function arrivalsAt(id, vehicles, now, toClock) {
  return vehicles
    .filter((v) => v.times.has(id) && v.times.get(id) >= now - 0.5 && v.lastStop !== id)
    .sort((a, b) => a.times.get(id) - b.times.get(id))
    .slice(0, 2)
    .map((v) => `<span class="wk-arr ${kind(v.mode)}">${esc(v.line)}</span> ${toClock(v.times.get(id))}`)
    .join(" · ");
}

/**
 * The rail as HTML.
 *
 * `myPos` may be null when there is no usable fix; the pin is left out and the
 * stops still list their arrivals. `boardId` names the stop the advice points
 * to, which is drawn as the one to aim for.
 */
export function railHtml({ route, vehicles, myPos, now, boardId, toClock, walkMinutes }) {
  const rows = route.points
    .map((p, i) => {
      const mine = myPos != null && p.pos >= myPos - 40
        ? `<span class="wk-eta">du ${toClock(Math.round(now + walkMinutes(route, myPos, p.pos)))}</span>`
        : "";
      const arr = p.siteId != null ? arrivalsAt(p.id, vehicles, now, toClock) : "";
      const passed = myPos != null && p.pos < myPos - 40 ? " passed" : "";
      const target = p.id === boardId ? " target" : "";
      return (
        `<button class="wk-stop${passed}${target}" data-pos="${p.pos}" style="top:${i * ROW}px">` +
        `<span class="wk-dot"></span>` +
        `<span class="wk-name">${esc(p.label)}</span>${mine}` +
        (arr ? `<span class="wk-arrs">${arr}</span>` : "") +
        `</button>`
      );
    })
    .join("");

  const dots = vehicles
    .filter((v) => v.pos != null)
    .map(
      (v) =>
        `<span class="wk-veh ${kind(v.mode)}" style="top:${yFor(route, v.pos)}px" ` +
        `title="${esc(v.line)} mot ${esc(v.next)}">${esc(v.line)}</span>`
    )
    .join("");

  const pin = myPos != null
    ? `<span class="wk-me" style="top:${yFor(route, myPos)}px" aria-label="Du är här"></span>`
    : "";

  const height = (route.points.length - 1) * ROW + 30;
  return `<div class="wk-rail" style="height:${height}px"><span class="wk-line"></span>${rows}${dots}${pin}</div>`;
}
