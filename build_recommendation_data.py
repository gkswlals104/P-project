"""Build candidate entrance points and public building-use summaries."""

import argparse
from collections import defaultdict
import csv
import json
from pathlib import Path

import numpy as np
from pyproj import Transformer
from shapely import Point, STRtree, linestrings, make_valid, shortest_line
from shapely.geometry import shape
from shapely.ops import transform


def read_asset(path):
    return json.loads(path.read_text(encoding="utf-8").split(" = ", 1)[1].strip().removesuffix(";"))


def building_uses(path, parcels):
    prefix = "서울특별시 관악구 "
    by_address = {prefix + parcel["address"]: parcel["pnu"] for parcel in parcels}
    uses = defaultdict(set)
    with path.open(encoding="cp949", newline="") as file:
        for row in csv.DictReader(file):
            pnu = by_address.get(" ".join(row["대지위치"].split()))
            use = row["주용도코드명"].strip()
            if pnu and use:
                uses[pnu].add(use)
    return {pnu: sorted(values) for pnu, values in sorted(uses.items())}


def entrance_points(parcels, data):
    project = Transformer.from_crs(4326, 5179, always_xy=True)
    unproject = Transformer.from_crs(5179, 4326, always_xy=True)
    district = transform(project.transform, shape(data["boundary"]))
    nodes = np.asarray(data["nodes"])
    xy = np.column_stack(project.transform(nodes[:, 1], nodes[:, 0]))
    walk_edges = [(u, v) for u, v, _, flags in data["edges"] if not flags & 4]
    streets = linestrings(xy[np.asarray(walk_edges, dtype=int)])
    closest_street = STRtree(streets)
    points = []
    for parcel in parcels:
        if (parcel["landUse"] != "대" or parcel["greenbelt"] or not parcel["zones"]
                or parcel["areaM2"] < 120 or (parcel["roadBoundaryM"] or 0) < 2):
            continue
        geometry = shape({"type": "MultiPolygon", "coordinates": parcel["polygons"]})
        polygon = transform(project.transform, make_valid(geometry))
        inner = polygon.buffer(-2)
        target = inner if not inner.is_empty else polygon.representative_point()
        street = streets[closest_street.nearest(target)]
        if target.distance(street) > 45:
            continue
        point = Point(shortest_line(target, street).coords[0])
        if polygon.contains(point) and district.covers(point):
            lon, lat = unproject.transform(point.x, point.y)
            points.append([parcel["pnu"], round(lat, 7), round(lon, 7)])
    return points


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("registry", type=Path, help="Seoul building-registry CSV (CP949)")
    parser.add_argument("--dist", type=Path, default=Path(__file__).parent / "dist")
    args = parser.parse_args()
    parcels = read_asset(args.dist / "parcel-data.js")
    data = read_asset(args.dist / "map-data.js")
    points = entrance_points(parcels, data)
    uses = building_uses(args.registry, parcels)
    payload = json.dumps({"points": points, "buildingUses": uses}, ensure_ascii=False, separators=(",", ":"))
    (args.dist / "recommendation-data.js").write_text(
        f"window.GWANAK_RECOMMENDATION_DATA = {payload};\n", encoding="utf-8",
    )
    print(f"{len(points):,} candidate entrances, {len(uses):,} parcels matched to building uses")


if __name__ == "__main__":
    main()
