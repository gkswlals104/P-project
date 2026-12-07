"""Extract surface subway entrances for the walking network from the saved OSM tiles."""
import json
import math
import re
from collections import defaultdict
from pathlib import Path
from zipfile import ZipFile

from shapely.geometry import Point, shape

ROOT = Path(__file__).resolve().parent
# Includes stations whose entrances serve both sides of the district boundary.
REQUIRED_STATIONS = {
    "관악산", "낙성대", "남태령", "당곡", "봉천", "사당",
    "서울대벤처타운", "서울대입구", "서원", "신대방", "신림",
}
# The 4 and 7 line names refer to the same interchange and share its entrances.
STATION_ALIASES = {"총신대입구(이수)": "이수", "총신대입구": "이수", "관악산(서울대)": "관악산"}
RESTRICTED = {"no", "private", "permit", "customers"}


def distance(a, b):
    longitude_scale = 111_195 * math.cos(math.radians((a["lat"] + b["lat"]) / 2))
    return math.hypot(111_195 * (a["lat"] - b["lat"]), longitude_scale * (a["lon"] - b["lon"]))


def read_nodes():
    nodes = {}
    dates = set()
    with ZipFile(ROOT / "source/osm-tiles.zip") as tiles:
        for tile in sorted(tiles.namelist()):
            data = json.loads(tiles.read(tile))
            dates.add(data["osm3s"]["timestamp_osm_base"][:10])
            for node in data["elements"]:
                if node["type"] == "node" and node.get("tags", {}).get("railway") in {"station", "subway_entrance"}:
                    nodes[node["id"]] = node
    return nodes.values(), sorted(dates)


def station_nodes(nodes):
    stations = defaultdict(list)
    for node in nodes:
        tags = node["tags"]
        if tags.get("railway") != "station" or not (
            tags.get("station") in {"subway", "light_rail"} or tags.get("network") == "수도권 전철"
        ):
            continue
        name = tags.get("name:ko") or tags.get("name")
        if name:
            stations[STATION_ALIASES.get(name, name)].append(node)
    return stations


def extract(nodes, bounds, stations):
    west, south, east, north = bounds
    exits = {}
    for node in nodes:
        tags = node["tags"]
        if tags.get("railway") != "subway_entrance" or not (
            west <= node["lon"] <= east and south <= node["lat"] <= north
        ):
            continue
        if tags.get("foot") in RESTRICTED or tags.get("access") in RESTRICTED or tags.get("locked") == "yes":
            continue
        label = tags.get("description:ko") or tags.get("description") or tags.get("name") or ""
        named = [name for name in stations if label.startswith(name + "역") or label.startswith(name + "(")]
        if not named:
            named = [name for alias, name in STATION_ALIASES.items() if label.startswith(alias + "역")]
        candidates = [(min(distance(point, node) for point in stations[name]), name) for name in named or stations]
        candidates.sort()
        gap, station = candidates[0]
        # Number-only records are associated by proximity, with a guard for ambiguous junctions.
        if gap > (400 if named else 240) or (not named and len(candidates) > 1 and candidates[1][0] - gap < 35):
            continue
        number = tags.get("ref") or (match[1] if (match := re.search(r"(\d+(?:-\d+)?)\s*번\s*출", label)) else None)
        if not number:
            continue
        key = station, number
        if key in exits and exits[key][0] <= gap:
            continue
        exits[key] = gap, [station + "역", number, [node["lat"], node["lon"]], node["id"]]
    return [row for _, row in sorted(exits.values(), key=lambda value: (value[1][0], value[1][1]))]


def district_stations(stations, entrances, boundary):
    district = shape(boundary)
    rows = []
    for name, nodes in sorted(stations.items()):
        label = name + "역"
        inside_exits = [point for station, _, point, _ in entrances
                        if station == label and district.covers(Point(*reversed(point)))]
        inside_nodes = [node for node in nodes if district.covers(Point(node["lon"], node["lat"]))]
        if not inside_nodes and not inside_exits:
            continue
        candidates = inside_nodes or nodes
        reference = inside_exits or [[node["lat"], node["lon"]] for node in candidates]
        center = [sum(values) / len(reference) for values in zip(*reference)]
        actual = min(candidates, key=lambda node: distance(node, {"lat": center[0], "lon": center[1]}))
        rows.append([label, [actual["lat"], actual["lon"]], not bool(inside_nodes)])
    return rows


def main():
    source = (ROOT / "dist/map-data.js").read_text(encoding="utf-8")
    data = json.loads(source.removeprefix("window.GWANAK_DATA = ").strip().removesuffix(";"))
    nodes, dates = read_nodes()
    stations = station_nodes(nodes)
    entrances = extract(nodes, data["bounds"], stations)
    missing = REQUIRED_STATIONS - {station.removesuffix("역") for station, *_ in entrances}
    if missing:
        raise ValueError(f"Stations without a documented entrance: {', '.join(sorted(missing))}")
    district = district_stations(stations, entrances, data["boundary"])
    result = {"dates": dates, "entrances": entrances, "districtStations": district}
    body = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
    (ROOT / "dist/subway-entrances.js").write_text(f"window.GWANAK_SUBWAY = {body};\n", encoding="utf-8")
    print(f"{len(entrances)} entrances at {len({row[0] for row in entrances})} stations")
    print(f"{len(district)} stations in or with an entrance in Gwanak: " + ", ".join(row[0] for row in district))
    for name in sorted(REQUIRED_STATIONS):
        print(name + "역", ", ".join(row[1] for row in entrances if row[0] == name + "역"))


if __name__ == "__main__":
    main()
