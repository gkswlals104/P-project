"""Build local, aggregate candidate evidence from the supplied project files."""

import argparse
from collections import defaultdict
import json
from pathlib import Path
import re

import geopandas as gpd
import pyarrow.parquet as pq
from shapely import STRtree, area, buffer, intersection, union_all
from shapely.geometry import mapping


def write_script(path, name, data):
    contents = json.dumps(data, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    path.write_text(f"window.{name} = {contents};\n", encoding="utf-8")


def round_coords(values):
    if isinstance(values[0], (int, float)):
        return [round(value, 7) for value in values]
    return [round_coords(value) for value in values]


def line_parts(geometry):
    if geometry.is_empty:
        return []
    if geometry.geom_type == "LineString":
        return [geometry]
    if hasattr(geometry, "geoms"):
        return [part for child in geometry.geoms for part in line_parts(child)]
    return []


def build_walk_volume(mobile, sites):
    district = gpd.read_file(sites, layer="gwanak_boundary").to_crs(5179).geometry.union_all()
    area = district.buffer(250)
    network = gpd.read_file(
        mobile / "network/network.gpkg", layer="links",
        bbox=area.bounds, columns=["link_id", "MODE", "LINK_NAME"],
    ).to_crs(5179)
    network = network[network.MODE.eq("road") & network.intersects(area)].set_index("link_id")
    if not network.index.is_unique:
        raise ValueError("Road link IDs must be unique.")
    network["geometry"] = network.geometry.intersection(area)
    network = network[network.length > 0].to_crs(4326).sort_index()
    if network.empty:
        raise ValueError("No road geometry in the analysis area.")

    trip_files = sorted((mobile / "trips").glob("trips_*.parquet"))
    days = [path.stem.removeprefix("trips_") for path in trip_files]
    link_files = {path.stem.removeprefix("links_"): path for path in (mobile / "links").glob("links_*.parquet")}
    if not days or set(days) != link_files.keys():
        raise ValueError("Trip and link files must have matching dates.")
    eligible_links = network.index.tolist()
    totals = defaultdict(int)
    for day, path in zip(days, trip_files):
        trips = pq.read_table(path, columns=["trip_no", "single_link"]).to_pandas()
        links = pq.read_table(
            link_files[day], columns=["link_id", "trip_no"],
            filters=[
                ("ROW_STATUS", "==", "used"), ("MODE", "==", 0),
                ("transfer_type", "==", 1), ("link_id", "in", eligible_links),
            ],
        ).to_pandas()
        if not trips.trip_no.is_unique or not links.trip_no.isin(trips.trip_no).all():
            raise ValueError(f"Invalid trip join for {day}.")
        moving = trips.loc[trips.single_link.eq(False), "trip_no"]
        counts = links[links.trip_no.isin(moving)].drop_duplicates().groupby("link_id").size()
        for link_id, count in counts.items():
            totals[link_id] += int(count)

    links = []
    for link_id, row in network.iterrows():
        if link_id not in totals:
            continue
        name = row.LINK_NAME
        if not isinstance(name, str) or not name.strip() or name.strip() in {"-", "미분류", "기타"}:
            name = None
        lines = [round_coords(tuple(part.coords)) for part in line_parts(row.geometry)]
        links.append({"id": str(link_id), "name": name, "trips": totals[link_id], "lines": lines})
    return {"days": days, "bufferM": 250, "links": links}


LAND_USE = dict(zip(
    "전 답 과 목 임 광 염 대 장 학 차 주 창 도 철 제 천 구 유 양 수 공 체 원 종 사 묘 잡".split(),
    "전 답 과수원 목장용지 임야 광천지 염전 대 공장용지 학교용지 주차장 주유소용지 창고용지 도로 철도용지 제방 하천 구거 유지 양어장 수도용지 공원 체육용지 유원지 종교용지 사적지 묘지 잡종지".split(),
))
EDGE_TOLERANCE_M = 0.5


def land_use(value):
    match = re.search(r"([가-힣])\s*$", value) if isinstance(value, str) else None
    return LAND_USE.get(match[1]) if match else None


def names_by_parcel(geometries, layer, values):
    names = [set() for _ in geometries]
    parcel_ids, layer_ids = STRtree(layer.geometry).query(geometries, predicate="intersects")
    overlaps = area(intersection(geometries[parcel_ids], layer.geometry.array[layer_ids])) >= 1
    for parcel_id, layer_id in zip(parcel_ids[overlaps], layer_ids[overlaps]):
        if isinstance(values[layer_id], str):
            names[parcel_id].add(values[layer_id])
    return [sorted(items) for items in names]


def build_parcels(sites):
    parcels = gpd.read_file(
        sites, layer="gwanak_parcels", columns=["pnu", "A3", "A4", "A5", "geom_area_m2"],
    ).to_crs(5179).sort_values("pnu").reset_index(drop=True)
    if not parcels.pnu.str.fullmatch(r"\d{19}").all() or not parcels.pnu.is_unique:
        raise ValueError("Invalid or duplicate parcel identifiers.")

    geometries = parcels.geometry.array
    zoning = gpd.read_file(sites, layer="seoul_zoning", columns=["DGM_NM"]).to_crs(5179)
    greenbelt = gpd.read_file(sites, layer="seoul_greenbelt", columns=[]).to_crs(5179)
    zones = names_by_parcel(geometries, zoning, zoning.DGM_NM.to_numpy())
    greenbelt_flags = names_by_parcel(geometries, greenbelt, ["개발제한구역"] * len(greenbelt))
    kinds = parcels.A5.map(land_use)
    road_envelopes = buffer(geometries[kinds.eq("도로")], EDGE_TOLERANCE_M)
    parcel_ids, road_ids = STRtree(road_envelopes).query(geometries, predicate="intersects")
    nearby_roads = defaultdict(list)
    for parcel_id, road_id in zip(parcel_ids, road_ids):
        nearby_roads[parcel_id].append(road_envelopes[road_id])

    result = []
    coordinates = parcels.to_crs(4326).geometry
    for i, row in enumerate(parcels.itertuples(index=False)):
        frontage = None
        if kinds.iloc[i] and kinds.iloc[i] != "도로":
            segment = geometries[i].boundary.intersection(union_all(nearby_roads.get(i, [])))
            frontage = round(segment.length, 1) if segment.length >= 2 else 0
        polygon = mapping(coordinates.iloc[i])
        rings = polygon["coordinates"] if polygon["type"] == "MultiPolygon" else [polygon["coordinates"]]
        result.append({
            "pnu": row.pnu, "address": f"{row.A3.removeprefix('서울특별시 관악구 ')} {row.A4}",
            "landUse": kinds.iloc[i], "areaM2": round(row.geom_area_m2, 2),
            "zones": zones[i], "roadBoundaryM": frontage,
            "greenbelt": bool(greenbelt_flags[i]), "polygons": round_coords(rings),
        })
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mobile", type=Path, help="Folder containing trips, links, and network")
    parser.add_argument("sites", type=Path, help="Site conditions GeoPackage")
    parser.add_argument("--output", type=Path, default=Path(__file__).parent / "dist")
    args = parser.parse_args()
    walk = build_walk_volume(args.mobile, args.sites)
    parcels = build_parcels(args.sites)
    write_script(args.output / "walk-volume-data.js", "GWANAK_WALK_VOLUME", walk)
    write_script(args.output / "parcel-data.js", "GWANAK_PARCELS", parcels)
    print(f"{len(walk['links']):,} pedestrian links, {len(parcels):,} parcels")


if __name__ == "__main__":
    main()
