// Wait for it, or keep walking?
//
// For every bus and tram still behind you, find the furthest stop ahead you can
// reach before it does. That is where to board: walking on to it costs nothing,
// since the vehicle will be there after you anyway. It is worth it when the ride
// from there gets you to the end of its line sooner than your feet would, and
// when the wait at that stop is within what the line is worth waiting for.

import { walkMinutes, pointById } from "./walk-geometry.js";

// Board times are whole minutes, so being exactly on time is not good enough.
const MARGIN = 0.5;
// Walking on to a later stop has to clear it by more. The walking times between
// stops are estimates, and arriving as the bus pulls away is the one outcome
// that costs more than having waited — so the margin grows with the walk.
const WALK_ON_MARGIN = 1.5;
const WALK_ON_SHARE = 0.1;

function marginFor(walk) {
  return walk <= 0 ? MARGIN : Math.max(WALK_ON_MARGIN, MARGIN + WALK_ON_SHARE * walk);
}
// Standing at a stop with a GPS fix that wobbles still counts as being there.
const AT_STOP_METRES = 40;
// A ride that saves less than this is not worth the faff of getting on.
const MIN_GAIN = 1;

export const BOARD = "board"; // the vehicle is due where you stand
export const WAIT = "wait"; // wait at the nearest stop ahead
export const WALK_ON = "walk_on"; // carry on and board further up
export const TOO_LONG = "too_long"; // it would catch you, but not soon enough
export const WALK = "walk"; // nothing worth waiting for

/** The option one vehicle offers, or null when it cannot help. */
function optionFor(route, myPos, now, vehicle) {
  const stops = [...vehicle.times.keys()]
    .map((id) => pointById(route, id))
    .filter((p) => p.pos >= myPos - AT_STOP_METRES && p.id !== vehicle.lastStop)
    .sort((a, b) => a.pos - b.pos);
  if (!stops.length) return null;

  let board = null;
  for (const stop of stops) {
    const walk = walkMinutes(route, myPos, stop.pos);
    if (now + walk <= vehicle.times.get(stop.id) - marginFor(walk)) board = stop;
  }
  if (!board) return null;

  const end = pointById(route, vehicle.lastStop);
  const endAt = vehicle.times.get(end.id);
  if (endAt == null) return null;
  const onFootAt = now + walkMinutes(route, myPos, end.pos);
  const gain = onFootAt - endAt;
  if (gain < MIN_GAIN) return null;

  const myArrival = now + walkMinutes(route, myPos, board.pos);
  const boardAt = vehicle.times.get(board.id);
  const wait = boardAt - myArrival;
  const firstAhead = stops[0];
  const here = Math.abs(board.pos - myPos) <= AT_STOP_METRES;

  let verdict;
  if (wait > vehicle.waitMax) verdict = TOO_LONG;
  else if (here) verdict = boardAt - now <= 1.5 ? BOARD : WAIT;
  else verdict = board.id === firstAhead.id ? WAIT : WALK_ON;

  return {
    line: vehicle.line,
    mode: vehicle.mode,
    journeyId: vehicle.journeyId,
    board: board.id,
    boardAt,
    myArrival,
    wait,
    alight: end.id,
    alightAt: endAt,
    // Where it leaves you is not the end of the walk: the rest is on foot, and
    // a later stop on another line is a decision for when you get there.
    finishAt: endAt + walkMinutes(route, end.pos, route.length),
    gain,
    verdict,
  };
}

/**
 * The advice for one position.
 *
 * `best` is the option that gets you to the end of the walk soonest among those
 * worth waiting for, or null when walking is the answer. `options` holds one
 * entry per vehicle that could help, worth it or not, for the view to list.
 */
export function advise(route, myPos, vehicles, now) {
  const onFoot = now + walkMinutes(route, myPos, route.length);
  const options = vehicles
    .map((v) => optionFor(route, myPos, now, v))
    .filter(Boolean)
    .sort((a, b) => a.finishAt - b.finishAt);

  // The same line can offer several runs; only the first worthwhile one matters
  // to the listing, the rest would just repeat it a few minutes later.
  const seen = new Set();
  const perLine = options.filter((o) => (seen.has(o.line) ? false : seen.add(o.line)));

  const best = perLine.find((o) => o.verdict !== TOO_LONG) || null;
  return {
    verdict: best ? best.verdict : WALK,
    best,
    options: perLine,
    onFoot,
  };
}
