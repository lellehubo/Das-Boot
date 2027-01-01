import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { legsOf, plan, trips } from "../js/route-anywhere.js";
import { routeFor } from "../js/walk-geometry.js";

const corridor = JSON.parse(readFileSync(new URL("../data/walk-corridor.json", import.meta.url)));
const lineStops = JSON.parse(readFileSync(new URL("../data/line-stops.json", import.meta.url)));
const legs = legsOf(lineStops);
const pace = routeFor(corridor, "tegeluddsvagen_3").minutesPerMetre;
const OFFICE = corridor.points.tegeluddsvagen_3;
const PIER = corridor.points.allmanna_grand;
const NOW = 8 * 60;
const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

const ODENPLAN = { lat: 59.3428, lon: 18.0496 };
const STUREPLAN = { lat: 59.3355, lon: 18.0738 };
const GARDET = { lat: 59.34808, lon: 18.10228 };

const MODE = { 7: "TRAM", 67: "BUS", 1: "BUS", 76: "BUS" };
const leg = (line, code) => legs.find((l) => l.line === line && l.directionCode === code);
const stopOf = (line, code, name) => leg(line, code).stops.find((s) => s.name === name);

/** Boards from runs: [line, direction, stop name, minutes after NOW]. */
function boards(runs) {
  const feeds = new Map();
  for (const [line, code, name, after] of runs) {
    const site = stopOf(line, code, name).site_id;
    if (!feeds.has(site)) feeds.set(site, { departures: [] });
    feeds.get(site).departures.push({
      line,
      mode: MODE[line],
      directionCode: code,
      journeyId: `${line}-${name}-${after}`,
      scheduled: clock(NOW + after),
      expected: clock(NOW + after),
    });
  }
  return feeds;
}

test("line-stops.json har hela linjerna och känner promenadvägens hållplatser", () => {
  assert.deepEqual(Object.keys(lineStops.lines).sort(), ["1", "67", "7", "76"]);
  const sites = new Set(legs.flatMap((l) => l.stops.map((s) => s.site_id)));
  for (const id of [1406, 1408, 1100, 1103, 9222, 9221, 1159]) assert.ok(sites.has(id), `site ${id}`);
  for (const l of legs) {
    assert.ok(l.stops.every((s, i) => i === 0 || s.min >= l.stops[i - 1].min), `${l.line}/${l.directionCode} i ordning`);
  }
});

test("från Stureplan blir buss 1 mot Frihamnen närmsta vägen till jobbet", () => {
  const p = plan(legs, STUREPLAN, OFFICE, pace);
  const run = [["1", 2, "Stureplan (på Sturegatan)", 6]];
  const r = trips(legs, STUREPLAN, OFFICE, boards(run), NOW, pace);
  assert.ok(p.sites.includes(stopOf("1", 2, "Stureplan (på Sturegatan)").site_id));
  const best = r.trips[0];
  assert.equal(best.rides.length, 1);
  assert.equal(best.rides[0].line, "1");
  assert.ok(["Gärdet", "Kampementsbacken", "Sandhamnsplan"].includes(best.rides[0].alight.name), best.rides[0].alight.name);
  assert.ok(best.finishAt < r.onFoot - 10);
});

test("från Gärdet hem: buss 1 till Värtavägen och 67 från Karlaplan mot Djurgården", () => {
  const p = plan(legs, GARDET, PIER, pace);
  const change = p.transfers.find((t) => t.from.line === "1" && t.to.line === "67");
  assert.ok(change, "bytet 1 till 67 finns");
  assert.equal(change.to.stops[change.k].name, "Karlaplan");
  const runs = [
    ["1", 1, "Gärdet", 3],
    ["67", 1, "Karlaplan", 14],
  ];
  const r = trips(legs, GARDET, PIER, boards(runs), NOW, pace);
  const best = r.trips[0];
  assert.deepEqual(best.rides.map((x) => x.line), ["1", "67"]);
  assert.equal(best.rides[1].alight.name, "Liljevalchs/Gröna Lund");
  assert.ok(best.finishAt < r.onFoot);
});

test("ett byte som inte hinns räknas inte", () => {
  // 67 leaves Karlaplan before buss 1 is even there.
  const runs = [
    ["1", 1, "Gärdet", 3],
    ["67", 1, "Karlaplan", 5],
  ];
  const r = trips(legs, GARDET, PIER, boards(runs), NOW, pace);
  assert.ok(r.trips.every((t) => t.rides.length === 1));
});

test("en avgång man inte hinner gå till visas inte", () => {
  const runs = [["67", 1, "Odenplan", 0.5]];
  const r = trips(legs, { lat: 59.3455, lon: 18.0496 }, OFFICE, boards(runs), NOW, pace);
  assert.equal(r.trips.length, 0);
});

test("utan avgångar blir det promenad hela vägen", () => {
  const r = trips(legs, ODENPLAN, OFFICE, new Map(), NOW, pace);
  assert.equal(r.trips.length, 0);
  assert.ok(r.onFoot > NOW + 30);
});

test("tavlorna som hämtas är få, så SL inte stryper", () => {
  for (const from of [ODENPLAN, STUREPLAN, GARDET]) {
    for (const goal of [OFFICE, PIER]) assert.ok(plan(legs, from, goal, pace).sites.length <= 8);
  }
});

// Hangövägen 18, kontoret sedan hösten 2026. Buss 76 stannar utanför.
const HANGO = corridor.points.hangovagen_office;

test("från båten vid Allmänna gränd: gå till Djurgårdsbron och ta 76 till kontoret", () => {
  const p = plan(legs, PIER, HANGO, pace);
  const bron = stopOf("76", 2, "Djurgårdsbron");
  assert.ok(p.sites.includes(bron.site_id), "76:ans tavla vid Djurgårdsbron hämtas");
  const r = trips(legs, PIER, HANGO, boards([["76", 2, "Djurgårdsbron", 14]]), NOW, pace);
  const best = r.trips[0];
  assert.equal(best.rides[0].line, "76");
  assert.equal(best.rides[0].alight.name, "Hangövägen");
  assert.ok(best.finishAt < r.onFoot - 10, "mycket fortare än att gå hela vägen");
});

test("från kontoret: 76 från Hangövägen mot bron, sedan promenad till båten", () => {
  const r = trips(legs, HANGO, PIER, boards([["76", 1, "Hangövägen", 3]]), NOW, pace);
  const best = r.trips[0];
  assert.equal(best.rides[0].line, "76");
  assert.equal(best.rides[0].board.name, "Hangövägen");
  assert.equal(best.rides[0].alight.name, "Djurgårdsbron");
  assert.ok(best.leaveAt >= NOW + 1 && best.leaveAt <= NOW + 3, "gå från kontoret lagom till bussen");
});
