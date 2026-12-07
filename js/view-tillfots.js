// "Till fots": on the walk from the boat to the office, or back, is a bus or
// tram about to catch up with you, and is it worth waiting for?
//
// Owns the GPS watch, its own departure fetching and the #jWalk panel. The
// Jobbet view hands it the destination, the direction and the boats home, and
// stops planning while it is open.

const VERSION = new URL(import.meta.url).search;
const [geo, track, decide, rail] = await Promise.all([
  import(`./walk-geometry.js${VERSION}`),
  import(`./vehicle-track.js${VERSION}`),
  import(`./walk-decision.js${VERSION}`),
  import(`./walk-rail.js${VERSION}`),
]);

const REFRESH_MS = 30_000;
// SL answers 429 when asked too often. Back off for a minute, keep what we have.
const BACKOFF_MS = 60_000;
// A line is only fetched once one of its stops is this close on foot.
const LOOKAHEAD_MIN = 15;
// Further from the walk than this, a fix says nothing about where on it you are.
const OFF_PATH_M = 250;
// A tapped stop stands in for the GPS this long.
const MANUAL_MS = 120_000;
// The bus stop and the pier at Liljevalchs share a board, which carries the boats.
const PIER_SITE = 1406;

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );

/**
 * `deps`: departures(siteId), toClock(min), and boatsHome(board) returning the
 * boats on the pier's board that call at the home pier, as minutes, soonest first.
 */
export async function createWalkMode(deps) {
  const res = await fetch(`data/walk-corridor.json${VERSION}`);
  if (!res.ok) throw new Error(`walk-corridor.json: HTTP ${res.status}`);
  const corridor = await res.json();

  let active = false;
  let route = null;
  let watchId = null;
  let fix = null; // { pos, offPath, accuracy, at }
  let coords = null; // the last raw fix, kept so a change of route can re-place it
  let gpsError = null;
  let manual = null; // { pos, at }
  let feeds = new Map();
  let lastFetch = 0;
  let pausedUntil = 0;
  let timer = null;
  let fetching = false;
  let again = false; // asked for while a fetch was in flight
  const host = document.getElementById("jWalk");

  function myPos() {
    if (manual && Date.now() - manual.at < MANUAL_MS) return manual.pos;
    if (fix && fix.offPath <= OFF_PATH_M) return fix.pos;
    return null;
  }

  function sitesToFetch() {
    const pos = myPos() ?? 0;
    const ids = new Set();
    for (const line of route.lines) {
      const last = geo.pointById(route, line.stops.at(-1));
      if (last.pos <= pos) continue;
      const ahead = line.stops.map((id) => geo.pointById(route, id)).find((p) => p.pos >= pos - 40);
      if (!ahead || geo.walkMinutes(route, pos, ahead.pos) > LOOKAHEAD_MIN) continue;
      for (const id of line.stops) ids.add(geo.pointById(route, id).siteId);
    }
    if (route.direction === geo.TO_HOME) ids.add(PIER_SITE);
    return [...ids];
  }

  async function refresh() {
    if (!active || !route || document.hidden || Date.now() < pausedUntil) return;
    // The first fix usually lands while the opening fetch is still out. Dropping
    // that request would leave the lines it brings into reach unfetched for a
    // whole tick, so it runs as soon as the current one is done.
    if (fetching) {
      again = true;
      return;
    }
    fetching = true;
    const sites = sitesToFetch();
    let results;
    try {
      results = await Promise.all(
        sites.map((id) => deps.departures(id).then((r) => [id, r], (e) => [id, e]))
      );
    } finally {
      fetching = false;
    }
    const next = new Map(feeds);
    for (const [id, r] of results) {
      if (r instanceof Error) {
        if (/HTTP 429/.test(r.message)) pausedUntil = Date.now() + BACKOFF_MS;
        // A board we could not fetch must not linger as if it were current.
        next.delete(id);
        console.warn(`till fots: ${r.message}`);
      } else next.set(id, r);
    }
    // Boards for lines no longer in reach go, so they cannot steer the advice.
    for (const id of [...next.keys()]) if (!sites.includes(id)) next.delete(id);
    feeds = next;
    if (results.some(([, r]) => !(r instanceof Error))) lastFetch = Date.now();
    if (again) {
      again = false;
      refresh();
    }
  }

  /** Fetch now rather than at the next tick when the position brings new lines into reach. */
  // A board that keeps failing would otherwise be retried on every GPS fix.
  let lastExtra = 0;
  function refreshIfMissing() {
    if (Date.now() - lastExtra < 10_000) return;
    if (!sitesToFetch().some((id) => !feeds.has(id))) return;
    lastExtra = Date.now();
    refresh();
  }

  function place() {
    if (!coords || !route) return;
    const hit = geo.project(route, coords.latitude, coords.longitude);
    fix = { ...hit, accuracy: coords.accuracy, at: Date.now() };
  }

  function onFix(p) {
    gpsError = null;
    coords = p.coords;
    place();
    refreshIfMissing();
  }

  function onGpsError(e) {
    gpsError = e.code === 1 ? "Positionen nekades." : "Ingen position än.";
  }

  function start(destinationId, direction) {
    setRoute(destinationId, direction);
    active = true;
    if (navigator.geolocation) {
      watchId = navigator.geolocation.watchPosition(onFix, onGpsError, {
        enableHighAccuracy: true,
        maximumAge: 10_000,
        timeout: 20_000,
      });
    } else gpsError = "Telefonen ger ingen position.";
    refresh();
    timer = setInterval(refresh, REFRESH_MS);
  }

  function stop() {
    active = false;
    if (watchId != null) navigator.geolocation.clearWatch(watchId);
    watchId = null;
    clearInterval(timer);
    fix = null;
    coords = null;
    manual = null;
  }

  /** Switch office or direction; positions are measured from the new start. */
  function setRoute(destinationId, direction) {
    if (route && route.destinationId === destinationId && route.direction === direction) return;
    route = geo.routeFor(corridor, destinationId, direction);
    // The phone sends nothing new while you stand still, so the last fix is
    // placed on the new route rather than waiting for the next one.
    fix = null;
    place();
    manual = null;
    feeds = new Map();
    if (active) refresh();
  }

  host.addEventListener("click", (e) => {
    const stopEl = e.target.closest(".wk-stop");
    if (!stopEl) return;
    manual = { pos: Number(stopEl.dataset.pos), at: Date.now() };
    refreshIfMissing();
    render(window.nowSE());
  });

  function render(se) {
    if (!active || !route) return;
    const now = se.min;
    const vehicles = track.trackVehicles(route, feeds, now);
    const pos = myPos();
    const advice = pos != null ? decide.advise(route, pos, vehicles, now) : null;
    const pick = advice ? worthTaking(advice) : null;

    host.innerHTML =
      headline(advice, pick, now) +
      rail.railHtml({
        route,
        vehicles,
        myPos: pos,
        now,
        boardId: pick?.board,
        toClock: deps.toClock,
        walkMinutes: geo.walkMinutes,
      }) +
      `<div class="landet-note">${esc(status())}</div>`;
  }

  const ride = (o) => (o.mode === "TRAM" ? `Spårvagn ${o.line}` : `Buss ${o.line}`);
  const label = (id) => geo.pointById(route, id).label;
  const clock = (m) => deps.toClock(Math.round(m));

  /** Going home the walk ends at the pier, so the boat it makes is the real arrival. */
  function boatAfter(t) {
    if (route.direction !== geo.TO_HOME) return null;
    return deps.boatsHome(feeds.get(PIER_SITE)).find((b) => b >= t + 1) ?? null;
  }

  function finish(t) {
    const boat = boatAfter(t);
    return boat != null ? `båten hem ${clock(boat)}` : `framme ${clock(t)}`;
  }

  /**
   * The ride the headline recommends, or null for walking.
   *
   * Going home the boat is the arrival. A ride that still lands you on the same
   * boat as walking saves nothing but a longer wait on the pier.
   */
  function worthTaking(advice) {
    const o = advice.best;
    if (!o || route.direction !== geo.TO_HOME) return o;
    const boat = boatAfter(o.finishAt);
    return boat != null && boat === boatAfter(advice.onFoot) ? null : o;
  }

  function headline(advice, pick, now) {
    if (!advice) {
      return (
        `<div class="leave"><div class="leave-lbl">Var är du?</div>` +
        `<div class="leave-why">${esc(positionHint())}</div></div>`
      );
    }
    const o = pick;
    const onFoot = `Till fots: ${finish(advice.onFoot)}.`;
    const sameBoat = !o && advice.best != null;
    if (!o) {
      const later = sameBoat ? null : advice.options[0];
      const why = sameBoat
        ? `Du hinner samma båt till fots. ${esc(ride(advice.best))} går om du vill slippa gå.`
        : later
          ? `${esc(ride(later))} hinner ikapp dig först vid ${esc(label(later.board))} ${clock(later.boardAt)}, för lång väntan.`
          : "Ingen buss eller spårvagn hinner ikapp och sparar tid.";
      const atEnd = route.direction === geo.TO_HOME ? `vid bryggan · ${finish(advice.onFoot)}` : "framme till fots";
      return card("Fortsätt gå", clock(advice.onFoot), atEnd, why, "");
    }
    const wait = Math.max(0, Math.round(o.wait));
    const lead = {
      [decide.BOARD]: ["Kliv på", ride(o), o.boardAt - now <= 0.5 ? "nu" : `om ${Math.ceil(o.boardAt - now)} min`],
      [decide.WAIT]: [
        "Vänta",
        `${ride(o)} ${clock(o.boardAt)}`,
        `vid ${label(o.board)} · du där ${clock(o.myArrival)}, ${wait} min väntan`,
      ],
      [decide.WALK_ON]: ["Gå vidare", label(o.board), `${ride(o)} där ${clock(o.boardAt)} · du ${clock(o.myArrival)}`],
    }[o.verdict];
    const why =
      `Av vid <b>${esc(label(o.alight))}</b> ${clock(o.alightAt)}, ${finish(o.finishAt)}. ` +
      `Sparar ca ${Math.round(o.gain)} min mot att gå dit.`;
    return card(lead[0], lead[1], lead[2], why, onFoot, o.verdict === decide.BOARD);
  }

  function card(lbl, big, cd, why, meta, urgent = false) {
    return (
      `<div class="leave wk-lead"><div class="leave-lbl">${esc(lbl)}</div>` +
      `<div class="leave-time">${esc(big)}</div>` +
      `<div class="leave-cd${urgent ? " now" : ""}">${esc(cd)}</div>` +
      `<div class="leave-why">${why}</div>` +
      `<div class="leave-meta">${esc(meta)}</div></div>`
    );
  }

  function positionHint() {
    if (fix && fix.offPath > OFF_PATH_M)
      return `Du är ${Math.round(fix.offPath)} m från promenadvägen. Tappa en hållplats nedan för att räkna därifrån.`;
    return `${gpsError || "Väntar på position…"} Tappa en hållplats nedan för att räkna därifrån.`;
  }

  function status() {
    const parts = [];
    if (Date.now() < pausedUntil) parts.push("SL begränsar anropen, väntar en minut.");
    const age = lastFetch ? Math.round((Date.now() - lastFetch) / 1000) : null;
    parts.push(age == null ? "Hämtar avgångar…" : age > 90 ? `Avgångarna är ${Math.round(age / 60)} min gamla.` : "Realtid från SL.");
    if (manual && Date.now() - manual.at < MANUAL_MS) parts.push("Räknar från hållplatsen du tappade.");
    else if (fix && fix.offPath <= OFF_PATH_M) parts.push(`GPS ±${Math.round(fix.accuracy)} m.`);
    parts.push("Gångtiderna mellan hållplatserna är uppskattade.");
    return parts.join(" ");
  }

  return {
    get active() {
      return active;
    },
    start,
    stop,
    setRoute,
    render,
  };
}
