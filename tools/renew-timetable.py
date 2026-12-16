#!/usr/bin/env python3
"""Renew line 80's timetable without a human, when two sources agree.

Run weekly by .github/workflows/timetable.yml. Steps:

1. Read the last period in TIMETABLES (index.html). More than 30 days left: done.
2. Fetch SL's printable editions (v80/h80/s80/w80.pdf) and pick the one whose
   "Giltig ..." text starts the day after the current period ends.
3. Extract departures with tools/extract-timetable.py.
4. Fetch the same days from SL Journey Planner and require an exact match for
   every day type and direction. Arrivals for data/boat-legs.json come from
   Journey Planner, since the PDF only prints some of them.
5. Probe each weekday holiday and eve in the period: it must run the weekend or
   the weekday list, or a subset of one of them (e.g. Christmas Eve without the
   evening runs), which then becomes its own day type for that date.
6. Write the new period last in TIMETABLES and in boat-legs.json.

Exit status is written to --status: "idle", "renewed", "waiting" (Journey
Planner has no data for the new period yet) or "needs-human". A markdown report
goes to --report. Never guesses a departure: anything unexplained is needs-human.

Usage: python tools/renew-timetable.py [--today YYYY-MM-DD] --report r.md --status s.txt
"""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import fitz  # pymupdf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
INDEX = os.path.join(ROOT, "index.html")
LEGS = os.path.join(ROOT, "data", "boat-legs.json")
EXTRACTOR = os.path.join(ROOT, "tools", "extract-timetable.py")
TZ = ZoneInfo("Europe/Stockholm")

PDF_URL = "https://kund.printhuset-sthlm.se/sl/{name}.pdf"
EDITIONS = ["v80", "h80", "s80", "w80"]
RENEW_WITHIN_DAYS = 30

SQ, AG, FB, FH = 1442, 312, 1451, 1001
JP_URL = (
    "https://journeyplanner.integration.sl.se/v2/trips?type_origin=any&name_origin=909100100{o:07d}"
    "&type_destination=any&name_destination=909100100{d:07d}&calc_number_of_trips=3"
    "&itd_date={date}&itd_time={t}&itd_trip_date_time_dep_arr=dep"
)

MONTHS = ["januari", "februari", "mars", "april", "maj", "juni", "juli", "augusti",
          "september", "oktober", "november", "december"]

# Day types the app knows, with label and the weekday that represents them.
TYPE_INFO = {
    "vardag": ("Vardag", 2),   # Wednesday
    "mtor": ("Mån–tors", 2),
    "fre": ("Fredag", 4),
    "helg": ("Helg", 5),       # Saturday; Sunday is checked as well
}

report = []


def say(line=""):
    report.append(line)
    print(line, file=sys.stderr)


# ---- Swedish holidays ----

def easter(year):
    a, b, c = year % 19, year // 100, year % 100
    d, e = b // 4, b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = c // 4, c % 4
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month = (h + l - 7 * m + 114) // 31
    day = (h + l - 7 * m + 114) % 31 + 1
    return date(year, month, day)


def holiday_candidates(year):
    """Public holidays plus the eves SL tends to treat specially."""
    e = easter(year)
    midsummer_eve = next(date(year, 6, d) for d in range(19, 26) if date(year, 6, d).weekday() == 4)
    return {
        date(year, 1, 1): "Nyårsdagen",
        date(year, 1, 6): "Trettondedag jul",
        e - timedelta(days=2): "Långfredag",
        e + timedelta(days=1): "Annandag påsk",
        date(year, 5, 1): "Första maj",
        e + timedelta(days=39): "Kristi himmelsfärd",
        date(year, 6, 6): "Nationaldagen",
        midsummer_eve: "Midsommarafton",
        date(year, 12, 24): "Julafton",
        date(year, 12, 25): "Juldagen",
        date(year, 12, 26): "Annandag jul",
        date(year, 12, 31): "Nyårsafton",
    }


# ---- Current state ----

def last_period():
    html = open(INDEX, encoding="utf-8").read()
    periods = re.findall(r'from: "(\d{4}-\d\d-\d\d)", to: "(\d{4}-\d\d-\d\d)"', html)
    return date.fromisoformat(periods[-1][0]), date.fromisoformat(periods[-1][1])


# ---- PDF ----

def fetch(url, binary=True):
    request = urllib.request.Request(url, headers={"User-Agent": "das-boot-timetable/1.0"})
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read()


def parse_validity(text):
    """'Giltig 13 december 2026–29 mars 2027' or 'Giltig 17 augusti–12 december 2026'."""
    months = "|".join(MONTHS)
    m = re.search(rf"Giltig\s+(\d{{1,2}}) ({months})(?: (\d{{4}}))?\s*[–-]\s*(\d{{1,2}}) ({months}) (\d{{4}})", text)
    if not m:
        return None
    d1, m1, y1, d2, m2, y2 = m.groups()
    end = date(int(y2), MONTHS.index(m2) + 1, int(d2))
    start_year = int(y1) if y1 else end.year
    start = date(start_year, MONTHS.index(m1) + 1, int(d1))
    if start > end:
        start = start.replace(year=start.year - 1)
    return start, end, m.group(0).replace("Giltig ", "")


def find_edition(wanted_start, workdir):
    seen = []
    for name in EDITIONS:
        try:
            data = fetch(PDF_URL.format(name=name))
        except urllib.error.URLError as error:
            seen.append(f"{name}: {error}")
            continue
        if not data.startswith(b"%PDF"):
            seen.append(f"{name}: inte en PDF")
            continue
        path = os.path.join(workdir, name + ".pdf")
        open(path, "wb").write(data)
        validity = parse_validity(fitz.open(path)[0].get_text())
        if not validity:
            seen.append(f"{name}: hittar ingen giltighetstext")
            continue
        seen.append(f"{name}: {validity[2]}")
        if validity[0] == wanted_start:
            return name, path, validity, seen
    return None, None, None, seen


def extract(path):
    result = subprocess.run([sys.executable, EXTRACTOR, path], capture_output=True, text=True, encoding="utf-8")
    if result.returncode != 0:
        raise RuntimeError(result.stderr)
    out = "\n".join(l for l in result.stdout.splitlines() if not l.startswith("warning:"))
    warnings = [l for l in result.stderr.splitlines() if l.startswith("warning:")]
    return json.loads(out), warnings


# ---- Journey Planner ----

def jp_get(url):
    for _ in range(8):
        try:
            return json.loads(fetch(url))
        except urllib.error.HTTPError as error:
            if error.code == 429:
                time.sleep(60)
                continue
            raise
        except urllib.error.URLError:
            time.sleep(10)
    raise RuntimeError("Journey Planner svarar inte")


def local(stamp):
    return datetime.fromisoformat(stamp.replace("Z", "+00:00")).astimezone(TZ)


def jp_day(day, origin, dest):
    """Every direct line 80 run origin->dest that day, as {departure: arrival}."""
    found = {}
    cursor = datetime.combine(day, datetime.min.time(), TZ).replace(hour=4)
    end = datetime.combine(day + timedelta(days=1), datetime.min.time(), TZ)
    while cursor < end:
        data = jp_get(JP_URL.format(o=origin, d=dest, date=cursor.strftime("%Y%m%d"), t=cursor.strftime("%H%M")))
        latest = None
        for journey in data.get("journeys", []):
            first = local(journey["legs"][0]["origin"]["departureTimePlanned"])
            latest = max(latest or first, first)
            rides = [l for l in journey["legs"] if l["transportation"].get("disassembledName")]
            if len(rides) == 1 and rides[0]["transportation"]["disassembledName"] == "80":
                dep = local(rides[0]["origin"]["departureTimePlanned"])
                arr = local(rides[0]["destination"]["arrivalTimePlanned"])
                if dep.date() == day:
                    found[dep.strftime("%H:%M")] = arr.strftime("%H:%M")
        cursor = latest + timedelta(minutes=1) if latest and latest >= cursor else cursor + timedelta(minutes=20)
        time.sleep(1.5)
    return dict(sorted(found.items()))


def jp_departures(day):
    """Departure lists per direction, as the app stores them."""
    to_ag = jp_day(day, SQ, AG)
    towards_ropsten = set(jp_day(day, SQ, FB)) | set(jp_day(day, SQ, FH))
    return {"nybroplan": sorted(to_ag), "ropsten": sorted(towards_ropsten)}


def jp_legs(day):
    to_ag, to_fh = jp_day(day, SQ, AG), jp_day(day, SQ, FH)
    return {
        "ropsten": {
            "saltsjoqvarn": {k: {"frihamnen_pier": v} for k, v in to_fh.items()},
            "allmanna_grand": {k: {"saltsjoqvarn": v} for k, v in jp_day(day, AG, SQ).items()},
        },
        "nybroplan": {
            "saltsjoqvarn": {k: {"allmanna_grand": v} for k, v in to_ag.items()},
            "frihamnen_pier": {k: {"saltsjoqvarn": v} for k, v in jp_day(day, FH, SQ).items()},
        },
    }


# ---- Comparison ----

def representative(start, end, weekday, skip):
    """First ordinary day of that weekday, a week into the period."""
    day = start + timedelta(days=7)
    while day <= end:
        if day.weekday() == weekday and day not in skip:
            return day
        day += timedelta(days=1)
    return None


def diff(pdf, jp):
    return sorted(set(pdf) - set(jp)), sorted(set(jp) - set(pdf))


def renew(today):
    start_now, end_now = last_period()
    days_left = (end_now - today).days
    say(f"Sista perioden i appen: {start_now}–{end_now}, {days_left} dagar kvar.")
    if days_left > RENEW_WITHIN_DAYS:
        return "idle", days_left

    workdir = tempfile.mkdtemp()
    wanted = end_now + timedelta(days=1)
    name, path, validity, seen = find_edition(wanted, workdir)
    say("Utgåvor hos SL: " + "; ".join(seen))
    if not name:
        say(f"Ingen utgåva börjar {wanted} än.")
        return "waiting", days_left
    start, end, valid_text = validity
    say(f"Ny utgåva: {name}.pdf, giltig {valid_text}.")

    tt, warnings = extract(path)
    for w in warnings:
        say(f"- extraktorn: {w}")
    # Chip order in the app: weekdays first, weekend last.
    types = sorted(tt["nybroplan"], key=lambda k: list(TYPE_INFO).index(k) if k in TYPE_INFO else 99)
    if sorted(tt["ropsten"]) != types or any(t not in TYPE_INFO for t in types):
        say(f"Okända dagtyper i PDF:en: {types}.")
        return "needs-human", days_left

    candidates = {**holiday_candidates(start.year), **holiday_candidates(end.year)}
    in_period = {d: n for d, n in candidates.items() if start <= d <= end}
    weekday_holidays = {d: n for d, n in in_period.items() if d.weekday() < 5}

    ok = True
    rep_days = {}
    for key in types:
        weekday = TYPE_INFO[key][1]
        days = [representative(start, end, weekday, in_period)]
        if key == "helg":
            days.append(representative(start, end, 6, in_period))
        rep_days[key] = days[0]
        for day in days:
            if day is None:
                say(f"Hittar ingen vanlig dag för {key} i perioden.")
                return "needs-human", days_left
            jp = jp_departures(day)
            if not jp["nybroplan"] and not jp["ropsten"]:
                say(f"Journey Planner har inga båtar {day} än.")
                return "waiting", days_left
            for direction in ("nybroplan", "ropsten"):
                only_pdf, only_jp = diff(tt[direction][key], jp[direction])
                status = "stämmer" if not (only_pdf or only_jp) else f"bara PDF {only_pdf}, bara JP {only_jp}"
                say(f"- {key} mot {direction} ({day}): {len(tt[direction][key])} avgångar, {status}")
                ok = ok and not (only_pdf or only_jp)
    if not ok:
        return "needs-human", days_left

    # Holidays and eves on weekdays: which list does each one run?
    holidays, special, special_tt = [], {}, {}
    weekday_key = lambda d: "fre" if "fre" in types and d.weekday() == 4 else ("mtor" if "mtor" in types else "vardag")
    for day, label in sorted(weekday_holidays.items()):
        jp = jp_departures(day)
        weekend = all(jp[x] == tt[x]["helg"] for x in jp)
        ordinary = all(jp[x] == tt[x][weekday_key(day)] for x in jp)
        if weekend:
            holidays.append(day.isoformat())
            say(f"- {label} {day}: helgschema")
        elif ordinary:
            say(f"- {label} {day}: vardagsschema")
        elif all(set(jp[x]) <= set(tt[x]["helg"]) for x in jp) or all(set(jp[x]) <= set(tt[x][weekday_key(day)]) for x in jp):
            key = re.sub(r"[^a-z]", "", label.lower().replace("å", "a").replace("ä", "a").replace("ö", "o"))
            special[day.isoformat()] = (key, label)
            special_tt[key] = jp
            say(f"- {label} {day}: egen lista, delmängd av den tryckta ({len(jp['nybroplan'])}/{len(jp['ropsten'])} avgångar)")
        else:
            say(f"- {label} {day}: följer ingen tryckt lista. Avgångar mot Nybroplan: {jp['nybroplan']}")
            return "needs-human", days_left

    legs = {}
    for key in types:
        day_legs = jp_legs(rep_days[key])
        for direction in day_legs:
            legs.setdefault(direction, {})[key] = day_legs[direction]
    for iso, (key, _label) in special.items():
        day_legs = jp_legs(date.fromisoformat(iso))
        for direction in day_legs:
            legs[direction][key] = day_legs[direction]
    for direction in ("ropsten", "nybroplan"):
        pairs = sum(len(v) for v in legs[direction][types[0]].values())
        say(f"- ankomster {direction}/{types[0]}: {pairs} par")

    write_period(start, end, valid_text, name, types, holidays, special, tt, special_tt)
    write_legs(start, end, valid_text, rep_days, special, legs)
    say(f"Ny period {start}–{end} inlagd i index.html och boat-legs.json.")
    return "renewed", days_left


# ---- Writing ----

def js_list(times):
    return "[" + ",".join(f'"{t}"' for t in times) + "]"


def write_period(start, end, valid_text, name, types, holidays, special, tt, special_tt):
    type_entries = [f'{{ key:"{k}", label:"{TYPE_INFO[k][0]}" }}' for k in types]
    for iso, (key, label) in special.items():
        type_entries.append(f'{{ key:"{key}", label:"{label}", onlyOn:"{iso}" }}')
    if "mtor" in types:
        pick = 'function(wd, helg){ return helg ? "helg" : (wd === 5 ? "fre" : "mtor"); }'
    else:
        pick = 'function(wd, helg){ return helg ? "helg" : "vardag"; }'
    rows = []
    for direction, pad in (("nybroplan", ""), ("ropsten", "  ")):
        lists = [f"{k}: {js_list(tt[direction][k])}" for k in types]
        lists += [f"{k}: {js_list(v[direction])}" for k, v in special_tt.items()]
        rows.append(f"        {direction}:{pad} {{ " + ", ".join(lists) + " }")
    special_line = ""
    if special:
        special_line = "      special: { " + ", ".join(f'"{iso}": "{k}"' for iso, (k, _l) in special.items()) + " },\n"
    block = (
        "    {\n"
        f'      from: "{start}", to: "{end}",\n'
        f'      valid: "{valid_text}",\n'
        f"      // Förnyad automatiskt ur {name}.pdf, avstämd mot Journey Planner.\n"
        f"      holidays: {js_list(holidays)},\n"
        f"{special_line}"
        f"      types: [{', '.join(type_entries)}],\n"
        f"      pick: {pick},\n"
        "      tt: {\n" + ",\n".join(rows) + "\n      }\n"
        "    }"
    )
    html = open(INDEX, encoding="utf-8").read()
    anchor = "\n  ];\n\n  // Vilken tabell"
    if html.count(anchor) != 1:
        raise RuntimeError("hittar inte slutet på TIMETABLES i index.html")
    html = html.replace(anchor, ",\n" + block + anchor)
    html = html.replace("    }\n,\n    {", "    },\n    {")
    open(INDEX, "w", encoding="utf-8", newline="\n").write(html)


def write_legs(start, end, valid_text, rep_days, special, legs):
    data = json.load(open(LEGS, encoding="utf-8"))
    days = ", ".join(f"{k} {d}" for k, d in rep_days.items())
    data["tables"].append({
        "from": start.isoformat(),
        "to": end.isoformat(),
        "valid": valid_text,
        "source": f"SL Journey Planner v2, planerade tider for {days}"
                  + (f" samt {', '.join(special)}" if special else "")
                  + ". Avgangarna stammer exakt med PDF:en.",
        "legs": legs,
    })
    with open(LEGS, "w", encoding="utf-8", newline="\n") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
        f.write("\n")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--today", default=datetime.now(TZ).date().isoformat())
    parser.add_argument("--report", required=True)
    parser.add_argument("--status", required=True)
    args = parser.parse_args()
    today = date.fromisoformat(args.today)
    try:
        status, days_left = renew(today)
    except Exception as error:  # report, never crash silently
        say(f"Fel: {error}")
        status, days_left = "needs-human", (last_period()[1] - today).days
    # Waiting is fine until the deadline is close.
    if status == "waiting" and days_left <= 7:
        say(f"Bara {days_left} dagar kvar och ingen ny tabell.")
        status = "needs-human"
    open(args.report, "w", encoding="utf-8").write("\n".join(report) + "\n")
    open(args.status, "w").write(status)
    print(status)


if __name__ == "__main__":
    main()
