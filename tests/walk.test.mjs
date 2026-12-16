import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { routeFor, project, pointById, walkMinutes, TO_HOME } from "../js/walk-geometry.js";
import { trackVehicles } from "../js/vehicle-track.js";
import { advise, BOARD, WAIT, WALK_ON, WALK } from "../js/walk-decision.js";

const corridor = JSON.parse(readFileSync(new URL("../data/walk-corridor.json", import.meta.url)));
const NOW = 8 * 60; // 08:00

const SITE = {
  liljevalchs: 1406,
  nordiska_museet: 1408,
  djurgardsbron: 1100,
  historiska_museet: 1103,
  karlaplan: 9222,
  storskarsgatan: 1143,
  kampementsbacken: 1142,
  gardet: 9221,
};
const MODE = { 7: "TRAM", 67: "BUS", 1: "BUS" };

/**
 * Boards built from runs: each run is [line, direction, journeyId, {stop: "HH:MM"}].
 * Every site in `fetched` gets a board even if no run calls there, which is what
 * a successful fetch with nothing on it looks like.
 */
function boards(runs, fetched = Object.keys(SITE)) {
  const feeds = new Map(fetched.map((id) => [SITE[id], { departures: [] }]));
  for (const [line, directionCode, journeyId, calls, extra = {}] of runs) {
    for (const [stop, time] of Object.entries(calls)) {
      const feed = feeds.get(SITE[stop]);
      if (!feed) continue;
      feed.departures.push({ line, mode: MODE[line], directionCode, journeyId, scheduled: time, expected: time, ...extra });
    }
  }
  return feeds;
}

const at = (route, id) => pointById(route, id).pos;

test("vägen till Tegeluddsvägen tar lika lång tid som den uppmätta promenaden", () => {
  const route = routeFor(corridor, "tegeluddsvagen_3");
  assert.equal(route.points[0].id, "allmanna_grand");
  assert.equal(route.points.at(-1).id, "tegeluddsvagen_3");
  assert.ok(Math.abs(walkMinutes(route, 0, route.length) - 48) < 0.01);
});

test("hem går samma väg baklänges och linjerna byter riktningskod", () => {
  const route = routeFor(corridor, "tegeluddsvagen_3", TO_HOME);
  assert.equal(route.points[0].id, "tegeluddsvagen_3");
  assert.equal(route.points.at(-1).id, "allmanna_grand");
  const bus1 = route.lines.find((l) => l.line === "1");
  assert.equal(bus1.directionCode, 1);
  assert.deepEqual(bus1.stops, ["gardet", "kampementsbacken", "storskarsgatan", "karlaplan"]);
});

test("till Hangövägen fortsätter buss 1 till Sandhamnsplan", () => {
  const route = routeFor(corridor, "hangovagen_office");
  assert.equal(route.lines.find((l) => l.line === "1").stops.at(-1), "sandhamnsplan");
  assert.equal(routeFor(corridor, "tegeluddsvagen_3").lines.find((l) => l.line === "1").stops.at(-1), "gardet");
});

test("en position på Narvavägen hamnar mellan Djurgårdsbron och Karlaplan", () => {
  const route = routeFor(corridor, "tegeluddsvagen_3");
  const here = project(route, 59.3365, 18.0918);
  assert.ok(here.offPath < 30);
  assert.ok(here.pos > at(route, "djurgardsbron") && here.pos < at(route, "karlaplan"));
  assert.ok(project(route, 59.31, 18.05).offPath > 1000);
});

test("en tur som försvunnit från förra hållplatsen är mellan den och nästa", () => {
  const route = routeFor(corridor, "tegeluddsvagen_3");
  const feeds = boards([
    ["67", 2, "J2", { nordiska_museet: "08:01", djurgardsbron: "08:03" }],
    ["67", 2, "J3", { liljevalchs: "08:20", nordiska_museet: "08:22" }],
  ]);
  const j2 = trackVehicles(route, feeds, NOW).find((v) => v.journeyId === "J2");
  assert.equal(j2.prev, "liljevalchs");
  assert.equal(j2.next, "nordiska_museet");
  assert.ok(j2.pos > at(route, "liljevalchs") && j2.pos < at(route, "nordiska_museet"));
});

test("en tur bortom vad tavlan räcker till har inte passerat, den är på väg", () => {
  const route = routeFor(corridor, "tegeluddsvagen_3");
  const feeds = boards([
    ["67", 2, "J3", { liljevalchs: "08:20", nordiska_museet: "08:22" }],
    ["67", 2, "J4", { nordiska_museet: "08:30" }],
  ]);
  const j4 = trackVehicles(route, feeds, NOW).find((v) => v.journeyId === "J4");
  assert.equal(j4.next, "liljevalchs");
  assert.equal(j4.times.get("liljevalchs"), NOW + 28);
  assert.equal(j4.pos, null);
});

test("en tavla som inte gick att hämta säger inte att bussen redan gått", () => {
  const route = routeFor(corridor, "tegeluddsvagen_3");
  const fetched = Object.keys(SITE).filter((id) => id !== "liljevalchs");
  const feeds = boards([["67", 2, "J2", { nordiska_museet: "08:05" }]], fetched);
  const j2 = trackVehicles(route, feeds, NOW).find((v) => v.journeyId === "J2");
  assert.equal(j2.prev, null);
  assert.equal(j2.pos, null);
});

test("turer åt fel håll och inställda turer räknas inte", () => {
  const route = routeFor(corridor, "tegeluddsvagen_3");
  const feeds = boards([
    ["67", 1, "BACK", { liljevalchs: "08:04" }],
    ["67", 2, "GONE", { liljevalchs: "08:06" }, { cancelled: true }],
  ]);
  assert.deepEqual(trackVehicles(route, feeds, NOW), []);
});

test("en tur som bara har sista hållplatsen kvar har lämnat promenaden", () => {
  const route = routeFor(corridor, "tegeluddsvagen_3");
  const feeds = boards([["67", 2, "OUT", { karlaplan: "08:01" }]]);
  assert.deepEqual(trackVehicles(route, feeds, NOW), []);
});

test("saknade tider längre fram fylls i från andra turers restid", () => {
  const route = routeFor(corridor, "tegeluddsvagen_3");
  const feeds = boards([
    ["1", 2, "A", { karlaplan: "08:02", storskarsgatan: "08:03", kampementsbacken: "08:04", gardet: "08:06" }],
    ["1", 2, "B", { karlaplan: "08:10" }],
  ]);
  const b = trackVehicles(route, feeds, NOW).find((v) => v.journeyId === "B");
  assert.equal(b.times.get("gardet"), NOW + 14);
});

test("spårvagnen som står inne där du står: kliv på", () => {
  const route = routeFor(corridor, "tegeluddsvagen_3");
  const feeds = boards([["7", 2, "T", { liljevalchs: "08:01", nordiska_museet: "08:03", djurgardsbron: "08:04" }]]);
  const advice = advise(route, at(route, "liljevalchs"), trackVehicles(route, feeds, NOW), NOW);
  assert.equal(advice.verdict, BOARD);
  assert.equal(advice.best.board, "liljevalchs");
});

test("67:an kommer om åtta minuter: gå vidare och kliv på vid Nordiska museet", () => {
  const route = routeFor(corridor, "tegeluddsvagen_3");
  const feeds = boards([
    ["67", 2, "J1", {
      liljevalchs: "08:08",
      nordiska_museet: "08:09",
      djurgardsbron: "08:11",
      historiska_museet: "08:12",
      karlaplan: "08:14",
    }],
  ]);
  const advice = advise(route, at(route, "liljevalchs"), trackVehicles(route, feeds, NOW), NOW);
  assert.equal(advice.verdict, WALK_ON);
  assert.equal(advice.best.board, "nordiska_museet");
  assert.ok(advice.best.wait >= 1.5 && advice.best.wait < 4);
});

test("en tunn marginal till nästa hållplats räcker inte: vänta på buss 1 där du är", () => {
  const route = routeFor(corridor, "tegeluddsvagen_3");
  // Storskärsgatan is 6.8 min on foot and the bus is there at 08:08: 0.7 min to
  // spare, which an estimated walk cannot promise.
  const feeds = boards([
    ["1", 2, "B", { karlaplan: "08:07", storskarsgatan: "08:08", kampementsbacken: "08:09", gardet: "08:11" }],
  ]);
  const advice = advise(route, at(route, "karlaplan"), trackVehicles(route, feeds, NOW), NOW);
  assert.equal(advice.best.board, "karlaplan");
});

test("buss 1 om sju minuter vid Karlaplan är värd att vänta på", () => {
  const route = routeFor(corridor, "tegeluddsvagen_3");
  const feeds = boards([
    ["1", 2, "B", { karlaplan: "08:07", storskarsgatan: "08:08", kampementsbacken: "08:09", gardet: "08:11" }],
  ]);
  const advice = advise(route, at(route, "karlaplan"), trackVehicles(route, feeds, NOW), NOW);
  assert.equal(advice.verdict, WAIT);
  assert.equal(advice.best.line, "1");
});

test("ingen buss som hinner ikapp: gå", () => {
  const route = routeFor(corridor, "tegeluddsvagen_3");
  const feeds = boards([
    ["1", 2, "LATE", { karlaplan: "08:25", storskarsgatan: "08:26", kampementsbacken: "08:27", gardet: "08:29" }],
  ]);
  const advice = advise(route, at(route, "karlaplan"), trackVehicles(route, feeds, NOW), NOW);
  assert.equal(advice.verdict, WALK);
  assert.equal(advice.best, null);
});

test("hemåt plockar buss 1 upp dig vid Gärdet mot Karlaplan", () => {
  const route = routeFor(corridor, "tegeluddsvagen_3", TO_HOME);
  const feeds = boards([
    ["1", 1, "H", { gardet: "08:02", kampementsbacken: "08:03", storskarsgatan: "08:05", karlaplan: "08:06" }],
  ]);
  const advice = advise(route, at(route, "gardet"), trackVehicles(route, feeds, NOW), NOW);
  assert.equal(advice.best.line, "1");
  assert.equal(advice.best.alight, "karlaplan");
});
