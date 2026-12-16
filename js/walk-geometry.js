// The walk itself: the stops in the order you pass them, how far along you are,
// and how long the rest of it takes on foot.
//
// Distances are straight lines between the points in walk-corridor.json, which
// is shorter than the streets. That is fine because the pace is derived from the
// same straight lines against a walk that was actually timed, so the minutes
// come out right even though the metres do not.

export const TO_WORK = "to_work";
export const TO_HOME = "to_home";

const EARTH_M = 6_371_000;
const RAD = Math.PI / 180;

/** Metres between two points. Equirectangular, which is exact enough across a city. */
export function metres(a, b) {
  const x = (b.lon - a.lon) * RAD * Math.cos(((a.lat + b.lat) / 2) * RAD);
  const y = (b.lat - a.lat) * RAD;
  return Math.hypot(x, y) * EARTH_M;
}

/** Point ids in the order they are walked towards work. */
function orderedIds(corridor, destinationId) {
  const tail = corridor.tails[destinationId];
  if (!tail) throw new Error(`walk-corridor.json: ingen väg till ${destinationId}`);
  return [...corridor.trunk, ...tail];
}

function withPositions(corridor, ids) {
  let pos = 0;
  return ids.map((id, i) => {
    const p = corridor.points[id];
    if (!p) throw new Error(`walk-corridor.json: okänd punkt ${id}`);
    if (i > 0) pos += metres(corridor.points[ids[i - 1]], p);
    return { id, label: p.label, lat: p.lat, lon: p.lon, siteId: p.site_id ?? null, pos };
  });
}

/** Minutes per metre, from the timed walk named in `pace`. */
function paceOf(corridor) {
  const { from, to, minutes } = corridor.pace;
  const points = withPositions(corridor, orderedIds(corridor, to));
  const a = points.find((p) => p.id === from);
  const b = points.find((p) => p.id === to);
  if (!a || !b || b.pos <= a.pos) throw new Error("walk-corridor.json: pace pekar inte längs vägen");
  return minutes / (b.pos - a.pos);
}

const otherWay = (code) => (code === 1 ? 2 : 1);

/**
 * The walk for one office and one direction.
 *
 * Going home the same points are walked backwards, positions are measured from
 * the office, and each line runs the other way, which flips its direction code.
 * A line keeps only the stops that lie on this particular walk, so buss 1 ends at
 * Gärdet for Tegeluddsvägen and at Sandhamnsplan for Hangövägen.
 */
export function routeFor(corridor, destinationId, direction = TO_WORK) {
  const ids = orderedIds(corridor, destinationId);
  if (direction === TO_HOME) ids.reverse();
  const points = withPositions(corridor, ids);
  const index = new Map(points.map((p, i) => [p.id, i]));

  const lines = Object.entries(corridor.lines).map(([line, spec]) => {
    const stops = spec.stops.filter((id) => index.has(id)).sort((a, b) => index.get(a) - index.get(b));
    const code = spec.to_work_direction_code;
    return {
      line,
      mode: spec.mode,
      stops,
      directionCode: direction === TO_HOME ? otherWay(code) : code,
      waitMax: spec.wait_max,
    };
  }).filter((l) => l.stops.length >= 2);

  return {
    direction,
    destinationId,
    points,
    index,
    length: points.at(-1).pos,
    minutesPerMetre: paceOf(corridor),
    lines,
  };
}

export function pointById(route, id) {
  return route.points[route.index.get(id)];
}

/** Minutes on foot between two positions along the route. */
export function walkMinutes(route, fromPos, toPos) {
  return Math.max(0, toPos - fromPos) * route.minutesPerMetre;
}

/**
 * Where a GPS fix lands on the route: the nearest point on any segment.
 *
 * `offPath` is how far the fix is from the line in metres, so the view can tell
 * a walk in progress from a phone that is somewhere else entirely.
 */
export function project(route, lat, lon) {
  let best = null;
  const lat0 = route.points[0].lat * RAD;
  const toXY = (p) => ({
    x: p.lon * RAD * Math.cos(lat0) * EARTH_M,
    y: p.lat * RAD * EARTH_M,
  });
  const me = toXY({ lat, lon });

  for (let i = 1; i < route.points.length; i++) {
    const a = route.points[i - 1];
    const b = route.points[i];
    const pa = toXY(a);
    const pb = toXY(b);
    const dx = pb.x - pa.x;
    const dy = pb.y - pa.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 ? Math.min(1, Math.max(0, ((me.x - pa.x) * dx + (me.y - pa.y) * dy) / len2)) : 0;
    const off = Math.hypot(me.x - (pa.x + t * dx), me.y - (pa.y + t * dy));
    if (!best || off < best.offPath) {
      best = { pos: a.pos + t * (b.pos - a.pos), offPath: off, segment: i - 1 };
    }
  }
  return best;
}
