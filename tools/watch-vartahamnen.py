#!/usr/bin/env python3
"""Look for the new line 80 pier in Värtahamnen in SL's stop data.

The pier by the office on Hangövägen is expected around April 2027, but no date
or name is public yet. Until it exists the route "Båten direkt till
Värtahamnen" in data/scenarios.json stays dormant. Run weekly by
.github/workflows/timetable.yml, this writes "found" to --status when SL lists a
pier close to the office that the app does not already know, so a human can wake
the route. "none" when there is nothing yet, "awake" once the route runs.

Usage: python tools/watch-vartahamnen.py --report r.md --status s.txt
"""

import argparse
import json
import math
import os
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STOP_POINTS = "https://transport.integration.sl.se/v1/stop-points"

# Hangövägen 18. The nearest piers in January 2027, Ropsten and Frihamnen, are
# 960 and 1200 metres away, so anything within this is new.
OFFICE = (59.34847, 18.11106)
RADIUS_M = 900
KNOWN_AREAS = {304, 8007, 8041}  # Ropsten, Frihamnen, Ropsten


def metres(lat, lon):
    dy = (lat - OFFICE[0]) * 111_320
    dx = (lon - OFFICE[1]) * 111_320 * math.cos(math.radians(OFFICE[0]))
    return math.hypot(dx, dy)


def dormant():
    with open(os.path.join(ROOT, "data", "scenarios.json"), encoding="utf-8") as f:
        scenarios = json.load(f)["scenarios"]
    route = next((s for s in scenarios if s["id"] == "boat_vartahamnen"), None)
    return route is not None and route.get("status") == "dormant"


def new_piers():
    with urllib.request.urlopen(STOP_POINTS, timeout=60) as r:
        points = json.load(r)
    found = []
    for p in points:
        if p.get("type") != "PIER" or p.get("lat") is None:
            continue
        area = (p.get("stop_area") or {}).get("id")
        near = metres(p["lat"], p["lon"]) <= RADIUS_M
        named = "värtahamn" in p.get("name", "").lower()
        if (near or named) and area not in KNOWN_AREAS:
            found.append(p)
    return found


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--report", required=True)
    ap.add_argument("--status", required=True)
    args = ap.parse_args()

    if not dormant():
        status, lines = "awake", ["Båten till Värtahamnen är redan väckt i scenarios.json. Inget att bevaka."]
    else:
        piers = new_piers()
        if not piers:
            status, lines = "none", ["Ingen ny brygga nära Hangövägen hos SL än."]
        else:
            status = "found"
            lines = [
                "SL listar nu en brygga nära kontoret på Hangövägen. Vägen \"Båten direkt till Värtahamnen\" kan väckas:",
                "",
            ]
            for p in piers:
                area = p.get("stop_area") or {}
                lines.append(
                    f"- **{p['name']}**: stop point {p['id']}, stop area {area.get('id')}, "
                    f"{p['lat']:.5f}, {p['lon']:.5f}, {round(metres(p['lat'], p['lon']))} m från Hangövägen 18"
                )
            lines += [
                "",
                "Att göra:",
                "1. Slå upp bryggans site-id i `/v1/sites` och sätt `site_id`, `gid` och koordinaten på `vartahamnen_pier` i `data/stops.json`.",
                "2. Kontrollera bryggans plats i `line_sequences.80` och lägg till den i `destination_aliases`.",
                "3. Ta med Saltsjöqvarn–Värtahamnen åt båda hållen i `jp_legs` i `tools/renew-timetable.py` och bygg om `data/boat-legs.json`.",
                "4. Mät promenaden `vartahamnen_pier` till `hangovagen_office` i `data/leg-times.json`.",
                "5. Ta bort `status: dormant` från `boat_vartahamnen` i `data/scenarios.json`.",
            ]

    with open(args.report, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    with open(args.status, "w", encoding="utf-8") as f:
        f.write(status)
    print(status)


if __name__ == "__main__":
    main()
