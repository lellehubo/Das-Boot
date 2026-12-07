// Where each bus and tram on the walk is, read off the departure boards.
//
// SL's open API has no vehicle positions, but every run keeps the same journey
// id at every stop. A run that has left a stop drops off that stop's board, so
// the first stop along the walk that still lists it is where it is heading next,
// and the one before is where it has just been.
//
// The board shows at most about six runs per line, so a run far up the line can
// be missing at a stop further on even though it will call there. Those times
// are filled in from how long the other runs take between the same two stops.

const MINUTES_IN_DAY = 1440;

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(":");
  return Number(h) * 60 + Number(m);
}

/** A board time as minutes relative to the same day as `now`, across midnight. */
function onClock(hhmm, now) {
  const t = toMinutes(hhmm);
  const d = t - now;
  if (d < -MINUTES_IN_DAY / 2) return t + MINUTES_IN_DAY;
  if (d > MINUTES_IN_DAY / 2) return t - MINUTES_IN_DAY;
  return t;
}

function median(values) {
  const s = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Each run of one line going our way, as stop id -> minutes. Cancelled runs are left out. */
function runsOf(route, spec, feeds, now) {
  const runs = new Map();
  for (const stopId of spec.stops) {
    const point = route.points[route.index.get(stopId)];
    const feed = feeds.get(point.siteId);
    if (!feed) continue;
    for (const d of feed.departures) {
      if (d.line !== spec.line || d.mode !== spec.mode) continue;
      if (d.directionCode != null && d.directionCode !== spec.directionCode) continue;
      if (d.cancelled || d.journeyId == null) continue;
      const time = d.expected || d.scheduled;
      if (!time) continue;
      const at = onClock(time, now);
      // Gone already. A minute of grace, since the board rounds to the minute.
      if (at < now - 1) continue;
      if (!runs.has(d.journeyId)) runs.set(d.journeyId, new Map());
      runs.get(d.journeyId).set(stopId, at);
    }
  }
  return runs;
}

/** Typical minutes from each stop to the next, learned from runs seen at both. */
function hopTimes(spec, runs) {
  const hops = [];
  for (let i = 1; i < spec.stops.length; i++) {
    const a = spec.stops[i - 1];
    const b = spec.stops[i];
    const seen = [];
    for (const times of runs.values()) {
      if (times.has(a) && times.has(b)) seen.push(times.get(b) - times.get(a));
    }
    hops.push(seen.length ? Math.max(0, median(seen)) : null);
  }
  return hops;
}

/** The latest time each stop's board lists for this line; -Infinity when it lists none. */
function horizons(spec, runs) {
  const latest = new Map(spec.stops.map((id) => [id, -Infinity]));
  for (const times of runs.values()) {
    for (const [id, at] of times) latest.set(id, Math.max(latest.get(id), at));
  }
  return latest;
}

/**
 * Every run of every line on the route that has not yet passed its last stop.
 *
 * Each vehicle carries `times` (stop id -> minutes, filled forward where the
 * board was cut short), `next` and `prev` stop ids, and `pos` in metres along
 * the route. `pos` is null for a run that has not reached the walk yet; `prev`
 * is then null too.
 */
export function trackVehicles(route, feeds, now) {
  const vehicles = [];
  for (const spec of route.lines) {
    // Only stops whose board actually arrived say anything about where a run is.
    // A failed fetch must not read as "the bus has already left".
    const known = spec.stops.filter((id) => feeds.has(route.points[route.index.get(id)].siteId));
    if (!known.length) continue;
    const runs = runsOf(route, spec, feeds, now);
    const hops = hopTimes(spec, runs);
    const horizon = horizons(spec, runs);

    for (const [journeyId, seen] of runs) {
      const times = new Map();
      let firstIdx = -1;
      for (let i = 0; i < spec.stops.length; i++) {
        const id = spec.stops[i];
        if (seen.has(id)) {
          times.set(id, seen.get(id));
          if (firstIdx < 0) firstIdx = i;
        } else if (firstIdx >= 0 && hops[i - 1] != null && times.has(spec.stops[i - 1])) {
          times.set(id, times.get(spec.stops[i - 1]) + hops[i - 1]);
        }
      }
      if (firstIdx < 0) continue;

      // Absent from an earlier board only means "already left" if that board
      // was fetched and reaches this far ahead. Later than everything it lists,
      // the run was simply cut off, so it is still to come there too.
      while (firstIdx > 0) {
        const before = spec.stops[firstIdx - 1];
        const hop = hops[firstIdx - 1];
        const fetched = known.includes(before);
        // A board listing nothing for the line was not cut off: the run has left.
        const listed = horizon.get(before);
        const cutOff =
          fetched && Number.isFinite(listed) && times.get(spec.stops[firstIdx]) - (hop ?? 0) > listed;
        if (!cutOff || hop == null) break;
        times.set(before, times.get(spec.stops[firstIdx]) - hop);
        firstIdx--;
      }

      const next = spec.stops[firstIdx];
      const nextAt = times.get(next);
      // Already past every stop where it could pick you up, and leaving the walk.
      if (firstIdx === spec.stops.length - 1 && firstIdx > 0) continue;
      const prevId = firstIdx > 0 ? spec.stops[firstIdx - 1] : null;
      const prev = prevId && known.includes(prevId) ? prevId : null;

      let pos = null;
      if (prev) {
        const a = route.points[route.index.get(prev)];
        const b = route.points[route.index.get(next)];
        const hop = hops[firstIdx - 1] ?? 2;
        const left = Math.max(0, nextAt - now);
        const frac = hop > 0 ? Math.min(1, Math.max(0, 1 - left / hop)) : 1;
        pos = a.pos + frac * (b.pos - a.pos);
      } else if (nextAt - now <= 0.5) {
        // At the stop right now, whatever we know about the one before.
        pos = route.points[route.index.get(next)].pos;
      }

      vehicles.push({
        line: spec.line,
        mode: spec.mode,
        journeyId,
        times,
        next,
        nextAt,
        prev,
        pos,
        waitMax: spec.waitMax,
        lastStop: spec.stops.at(-1),
      });
    }
  }
  return vehicles.sort((a, b) => a.nextAt - b.nextAt);
}
