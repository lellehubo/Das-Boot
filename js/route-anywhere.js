// "Till fots" away from the walk: from wherever the phone is, the quickest way to
// the office, or to the boat home, using only buss 67, spårvagn 7, buss 1 and
// buss 76 (Djurgårdsbron to the office at Hangövägen).
//
// Journey Planner cannot be told to stick to those lines (see api-sl.js), so the
// trip is put together here: walk to a stop, ride, at most one change, walk on.
// Departures are realtime from the stop boards. Ride times between stops are the
// planned ones in line-stops.json, since a board only shows where a run leaves.

import { metres } from "./walk-geometry.js";

// Further than this on foot to the first stop, the trip is not worth listing.
export const MAX_WALK_MIN = 15;
// A change of line on foot, at most.
const MAX_TRANSFER_MIN = 5;
// Time to get from one vehicle onto the next, on top of the walk between them.
const CHANGE_MIN = 1;
// Boards per refresh. SL answers 429 when asked too often.
const MAX_SITES = 8;
// Of the stops in reach, boards are fetched for this many per line and direction.
const NEAREST_PER_LEG = 2;
// A ride has to beat walking the whole way by this much to be shown.
const MIN_GAIN = 2;

const MINUTES_IN_DAY = 1440;

function toMinutes(hhmm) {
  const [h, m] = hhmm.split(":");
  return Number(h) * 60 + Number(m);
}

/** A board time on the same day as `now`, across midnight. */
function onClock(hhmm, now) {
  const t = toMinutes(hhmm);
  const d = t - now;
  if (d < -MINUTES_IN_DAY / 2) return t + MINUTES_IN_DAY;
  if (d > MINUTES_IN_DAY / 2) return t - MINUTES_IN_DAY;
  return t;
}

/** Each line and direction as an ordered list of stops. */
export function legsOf(lineStops) {
  const out = [];
  for (const [line, spec] of Object.entries(lineStops.lines)) {
    for (const [code, stops] of Object.entries(spec.directions)) {
      out.push({ line, mode: spec.mode, directionCode: Number(code), stops });
    }
  }
  return out;
}

const walk = (a, b, pace) => metres(a, b) * pace;

/**
 * The stops worth asking for departures, nearest first.
 *
 * A boarding stop is any stop within reach on foot, on a direction that later
 * comes closer to the goal than the stop itself. For each pair of lines the one
 * change with the shortest walk is added too, so a two-line trip has a board at
 * both ends.
 */
export function plan(legs, from, goal, pace) {
  const boardings = [];
  for (const leg of legs) {
    leg.stops.forEach((stop, i) => {
      const reach = walk(from, stop, pace);
      if (reach > MAX_WALK_MIN || stop.site_id == null) return;
      const closer = leg.stops.slice(i + 1).some((s) => walk(s, goal, pace) < walk(stop, goal, pace) - MIN_GAIN);
      if (closer) boardings.push({ leg, i, reach });
    });
  }

  const transfers = [];
  const firstLegs = new Set(boardings.map((b) => b.leg));
  for (const a of firstLegs) {
    const from_i = Math.min(...boardings.filter((b) => b.leg === a).map((b) => b.i));
    for (const b of legs) {
      if (b.line === a.line) continue;
      let best = null;
      for (let j = from_i + 1; j < a.stops.length; j++) {
        b.stops.forEach((stop, k) => {
          if (stop.site_id == null) return;
          const w = walk(a.stops[j], stop, pace);
          if (w > MAX_TRANSFER_MIN) return;
          // The change that gets you there soonest on paper, waits left out. The
          // shortest walk alone would pick a shared stop far down the first line,
          // like riding buss 1 on to Humlegården to meet the 67 that Karlaplan has.
          let onward = Infinity;
          for (let m = k + 1; m < b.stops.length; m++) {
            onward = Math.min(onward, b.stops[m].min - stop.min + walk(b.stops[m], goal, pace));
          }
          if (onward >= walk(stop, goal, pace) - MIN_GAIN) return;
          const cost = a.stops[j].min - a.stops[from_i].min + w + onward;
          if (!best || cost < best.cost) best = { from: a, j, to: b, k, w, cost };
        });
      }
      // A change that cannot beat walking the whole way is not worth a board.
      const reach = Math.min(...boardings.filter((x) => x.leg === a).map((x) => x.reach));
      if (best && reach + best.cost < walk(from, goal, pace) - MIN_GAIN) transfers.push(best);
    }
  }
  transfers.sort((x, y) => x.cost - y.cost);

  // Boards to fetch: the nearest stops of each line and direction, then the
  // changes. Asking for every stop in reach trips SL's rate limit.
  const sites = [];
  const add = (id) => {
    if (id != null && !sites.includes(id)) sites.push(id);
  };
  const nearest = [];
  for (const leg of new Set(boardings.map((b) => b.leg))) {
    nearest.push(...boardings.filter((b) => b.leg === leg).sort((x, y) => x.reach - y.reach).slice(0, NEAREST_PER_LEG));
  }
  nearest.sort((x, y) => x.reach - y.reach).forEach((b) => add(b.leg.stops[b.i].site_id));
  transfers.forEach((t) => add(t.to.stops[t.k].site_id));
  return { boardings, transfers, sites: sites.slice(0, MAX_SITES) };
}

/** Runs of one leg leaving a stop at or after `earliest`, from that stop's board. */
function runsAt(feeds, leg, stop, earliest, now) {
  const feed = feeds.get(stop.site_id);
  if (!feed) return [];
  return feed.departures
    .filter(
      (d) =>
        d.line === leg.line &&
        d.mode === leg.mode &&
        (d.directionCode == null || d.directionCode === leg.directionCode) &&
        !d.cancelled &&
        (d.expected || d.scheduled)
    )
    .map((d) => ({ at: onClock(d.expected || d.scheduled, now), journeyId: d.journeyId, realtime: !!d.expected }))
    .filter((r) => r.at >= earliest)
    .sort((x, y) => x.at - y.at);
}

/** Where to get off one ride: the stop that leaves the least to walk. */
function bestAlight(leg, i, at, goal, pace) {
  let best = null;
  for (let j = i + 1; j < leg.stops.length; j++) {
    const alightAt = at + (leg.stops[j].min - leg.stops[i].min);
    const finishAt = alightAt + walk(leg.stops[j], goal, pace);
    if (!best || finishAt < best.finishAt) best = { j, alightAt, finishAt };
  }
  return best;
}

/**
 * Trips from `from` to `goal`, soonest arrival first, plus the walk all the way.
 *
 * `feeds` maps site id to a board as api-sl.js returns it. `now` is minutes
 * since midnight. Each trip lists its rides; a ride is
 * { line, mode, board, boardAt, alight, alightAt }.
 */
export function trips(legs, from, goal, feeds, now, pace) {
  const { boardings, transfers } = plan(legs, from, goal, pace);
  const onFoot = now + walk(from, goal, pace);
  const found = [];

  for (const b of boardings) {
    const stop = b.leg.stops[b.i];
    for (const run of runsAt(feeds, b.leg, stop, now + b.reach, now).slice(0, 3)) {
      const first = { line: b.leg.line, mode: b.leg.mode, board: stop, boardAt: run.at };
      const leaveAt = run.at - b.reach;

      const direct = bestAlight(b.leg, b.i, run.at, goal, pace);
      if (direct) {
        found.push({
          leaveAt,
          finishAt: direct.finishAt,
          rides: [{ ...first, alight: b.leg.stops[direct.j], alightAt: direct.alightAt }],
        });
      }

      for (const t of transfers) {
        if (t.from !== b.leg || t.j <= b.i) continue;
        const changeAt = run.at + (b.leg.stops[t.j].min - stop.min);
        const next = runsAt(feeds, t.to, t.to.stops[t.k], changeAt + t.w + CHANGE_MIN, now)[0];
        if (!next) continue;
        const second = bestAlight(t.to, t.k, next.at, goal, pace);
        found.push({
          leaveAt,
          finishAt: second.finishAt,
          rides: [
            { ...first, alight: b.leg.stops[t.j], alightAt: changeAt },
            { line: t.to.line, mode: t.to.mode, board: t.to.stops[t.k], boardAt: next.at, alight: t.to.stops[second.j], alightAt: second.alightAt },
          ],
        });
      }
    }
  }

  const worth = found.filter((t) => t.finishAt <= onFoot - MIN_GAIN);
  // Soonest there; on a tie the one that lets you leave later, then fewer changes.
  worth.sort((x, y) => x.finishAt - y.finishAt || y.leaveAt - x.leaveAt || x.rides.length - y.rides.length);

  // The same first run should not crowd the list with ways of finishing it.
  const seen = new Set();
  const distinct = worth.filter((t) => {
    const key = `${t.rides[0].line}@${t.rides[0].boardAt}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { onFoot, trips: distinct };
}
