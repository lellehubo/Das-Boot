#!/usr/bin/env python3
"""Build data/line-stops.json: every stop of buss 67, spårvagn 7, buss 1 and buss 76.

"Till fots" plans from wherever the phone is, so it needs each line's whole
route, not only the stretch along the walk. For each line and direction this
asks Journey Planner for a ride between the two termini and keeps the leg's
stopSequence: stop order, coordinates and planned minutes from the first stop.
Each stop is mapped to its SL Transport site id (the departure boards) through
the stop areas in /v1/sites.

Journey Planner prefers the metro for long trips, so several departure times are
tried and only a journey that rides the line itself from end to end is kept.

Usage: PYTHONIOENCODING=utf-8 python tools/build-line-stops.py > data/line-stops.json
"""

import json
import sys
import time
import urllib.request
from datetime import datetime, timedelta, timezone

SITES = "https://transport.integration.sl.se/v1/sites?expand=true"
TRIPS = (
    "https://journeyplanner.integration.sl.se/v2/trips?type_origin=any&name_origin={o}"
    "&type_destination=any&name_destination={d}&calc_number_of_trips=3"
    "&itd_date={date}&itd_time={t}&itd_trip_date_time_dep_arr=dep"
)

# Line, mode, and termini as (site id, direction code at the departure boards)
# for the direction that ends there. Codes read off the Karlaplan and Nordiska
# museet boards in December 2026.
LINES = {
    "67": {"mode": "BUS", "ends": {1: 1420, 2: 3416}},   # Blockhusudden / Frösundavik
    "7": {"mode": "TRAM", "ends": {1: 1400, 2: 9001}},   # Waldemarsudde / T-Centralen
    "1": {"mode": "BUS", "ends": {1: 9811, 2: 1001}},    # Stora Essingen / Frihamnen
    # Only Djurgårdsbron to Ropsten, past the office at Hangövägen. West of the
    # bridge the line runs beside the 7, and Journey Planner will not ride it all
    # the way from Nybroplan when the metro is quicker. Codes read off the
    # Hangövägen and Djurgårdsbron boards in January 2027: 1 is towards Norra
    # Hammarbyhamnen, 2 towards Ropsten.
    "76": {"mode": "BUS", "ends": {1: 1100, 2: 9220}},   # Djurgårdsbron / Ropsten
}


def get(url):
    for _ in range(6):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code != 429:
                raise
            time.sleep(60)
    raise RuntimeError(url)


def gid(site):
    return f"909100100{site:07d}"


def minutes(stamp, start):
    t = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    return round((t - start).total_seconds() / 60, 1)


def ride(line, origin, dest):
    """The stopSequence of one ride on `line` from origin site to dest site."""
    # A weekday: weekend rides are quicker and would make every change look easier.
    day = datetime.now(timezone.utc) + timedelta(days=1)
    while day.weekday() >= 5:
        day += timedelta(days=1)
    for hour in ("0900", "1100", "1300", "1500", "1900"):
        data = get(TRIPS.format(o=gid(origin), d=gid(dest), date=day.strftime("%Y%m%d"), t=hour))
        for journey in data.get("journeys", []):
            rides = [l for l in journey["legs"] if l["transportation"].get("disassembledName")]
            if len(rides) == 1 and rides[0]["transportation"]["disassembledName"] == line:
                return rides[0]["stopSequence"]
        time.sleep(1.5)
    raise RuntimeError(f"ingen direktresa med linje {line} från {origin} till {dest}")


def main():
    # Several sites can share a stop area (Karlaplan and Värtavägen both hold
    # 10045 and 10207). The site named like the stop wins; otherwise the first.
    area_sites = {}
    for site in get(SITES):
        for area in site.get("stop_areas", []):
            area_sites.setdefault(area, []).append(site)

    def site_for(area, name):
        sites = area_sites.get(area, [])
        named = [s for s in sites if s["name"] == name]
        return (named or sites or [{"id": None}])[0]["id"]

    out = {
        "schema_version": 1,
        "note": "Alla hallplatser for 67, 7 och 1 i bada riktningar, och 76 mellan Djurgardsbron och Ropsten, byggd av tools/build-line-stops.py ur Journey Planner och /v1/sites. "
                "min ar planerade minuter fran forsta hallplatsen, for att rakna restid mellan tva hallplatser.",
        "built": datetime.now(timezone.utc).date().isoformat(),
        "lines": {},
    }
    for line, spec in LINES.items():
        directions = {}
        for code, end in spec["ends"].items():
            start = spec["ends"][1 if code == 2 else 2]
            seq = ride(line, start, end)
            t0 = datetime.fromisoformat(
                (seq[0].get("departureTimePlanned") or seq[0]["arrivalTimePlanned"]).replace("Z", "+00:00")
            )
            stops = []
            for s in seq:
                area = int(s["parent"]["properties"]["stopId"][-5:])
                stamp = s.get("arrivalTimePlanned") or s.get("departureTimePlanned")
                # The platform's own short name can be a letter ("C" at Odenplan); the
                # stop it belongs to carries the real one.
                parent = s["parent"]
                name = parent.get("disassembledName") or parent["name"].split(",")[0]
                stops.append({
                    "name": name,
                    "site_id": site_for(area, name),
                    "lat": round(s["coord"][0], 6),
                    "lon": round(s["coord"][1], 6),
                    "min": minutes(stamp, t0),
                })
            missing = [s["name"] for s in stops if s["site_id"] is None]
            if missing:
                print(f"warning: linje {line} riktning {code}: inget site-id för {missing}", file=sys.stderr)
            directions[str(code)] = stops
            print(f"linje {line} riktning {code}: {len(stops)} hållplatser, {stops[-1]['min']} min", file=sys.stderr)
        out["lines"][line] = {"mode": spec["mode"], "directions": directions}

    json.dump(out, sys.stdout, ensure_ascii=False, indent=1)
    print()


if __name__ == "__main__":
    main()
