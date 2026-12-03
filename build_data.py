"""Build the browser's walking and bicycling networks from public OSM tiles."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime
import json
import re
import unicodedata
from pathlib import Path
from zipfile import ZipFile

from openpyxl import load_workbook
from pyproj import Geod
from shapely.geometry import Point, shape

ROOT = Path(__file__).resolve().parent
GEOD = Geod(ellps="WGS84")
FOOT_PUBLIC = {"yes", "designated", "permissive", "official"}
RESTRICTED = {"no", "private", "permit", "customers", "delivery", "destination", "agricultural"}
LOCAL_WAYS = {"footway", "path", "steps", "pedestrian", "living_street", "residential", "unclassified", "service", "track"}
LARGER_WAYS = {"primary", "secondary", "tertiary", "primary_link", "secondary_link", "tertiary_link"}
CLASSES = {
    "library": ("culture", "도서관"),
    "marketplace": ("shopping", "시장"),
    "hospital": ("health", "병원"),
    "clinic": ("health", "의원·클리닉"),
    "doctors": ("health", "의원"),
    "pharmacy": ("health", "약국"),
    "dentist": ("health", "치과"),
    "school": ("education", "학교"),
    "kindergarten": ("education", "유치원"),
    "childcare": ("education", "보육시설"),
    "community_centre": ("civic", "주민공동시설"),
    "social_facility": ("civic", "복지시설"),
    "townhall": ("civic", "행정기관"),
    "public_building": ("civic", "공공시설"),
    "post_office": ("civic", "우체국"),
    "police": ("civic", "경찰시설"),
    "fire_station": ("civic", "소방시설"),
    "restaurant": ("shopping", "음식점"),
    "cafe": ("shopping", "카페"),
    "bank": ("shopping", "금융기관"),
    "cinema": ("culture", "영화관"),
    "theatre": ("culture", "공연장"),
    "arts_centre": ("culture", "문화시설"),
    "park": ("culture", "공원"),
    "playground": ("culture", "놀이터"),
    "sports_centre": ("culture", "체육시설"),
    "fitness_centre": ("culture", "운동시설"),
    "pitch": ("culture", "운동장"),
    "nature_reserve": ("culture", "자연보호공간"),
    "supermarket": ("shopping", "마트"),
    "convenience": ("shopping", "편의점"),
    "grocery": ("shopping", "식료품점"),
    "greengrocer": ("shopping", "채소·과일가게"),
    "bakery": ("shopping", "제과점"),
    "department_store": ("shopping", "백화점"),
    "mall": ("shopping", "쇼핑센터"),
    "chemist": ("shopping", "생활용품점"),
    "laundry": ("shopping", "세탁소"),
}
EXCEL_CLASSES = {
    "도서관": ("culture", "도서관"), "공원": ("culture", "공원"), "시장": ("shopping", "시장"),
    # 2026-12-03 추가: 학습시설·문화시설·생활체육시설·행정복지·교육보육·장보기(마트/편의점/식료품점) 통합
    "학원": ("education", "학원"), "교습소": ("education", "교습소"), "평생교육시설": ("education", "평생교육시설"),
    "문화시설": ("culture", "문화시설"), "생활체육시설": ("culture", "체육시설"),
    "주민센터": ("civic", "주민센터"), "복지관": ("civic", "복지시설"),
    "경로당": ("civic", "경로당"), "돌봄시설": ("education", "돌봄시설"),
    "어린이집": ("education", "보육시설"), "유치원": ("education", "유치원"), "학교": ("education", "학교"),
    "마트·슈퍼": ("shopping", "마트"), "편의점": ("shopping", "편의점"), "식료품점": ("shopping", "식료품점"),
}
BBOX = [126.878, 37.418, 127.010, 37.513]
BIKE_BBOX = [126.854, 37.401, 127.033, 37.529]
BIKE_ROADS = LARGER_WAYS | {"cycleway", "living_street", "residential", "unclassified", "road", "service", "track"}
NO_BIKE = RESTRICTED | {"use_sidepath"}
ONEWAY_FORWARD = {"yes", "true", "1"}
STEPS_FLAG = 4
DISMOUNT_FLAG = 8
MEDICAL_URL = "https://www.data.go.kr/data/15051059/fileData.do"
# Pedestrians and the Urim Market entrance are visible on this shared stretch:
# https://kko.to/hKA26jpO_H and https://map.kakao.com/link/roadview/37.470260,126.921020
SURVEYED_WALK_STRETCHES = {278031855: (2824627207, 4123682075)}


def walkable(tags, surveyed=False):
    foot = tags.get("foot")
    kind = tags.get("highway")
    if foot in RESTRICTED or tags.get("locked") == "yes" or tags.get("indoor") == "yes":
        return False
    if tags.get("access") in RESTRICTED and foot not in FOOT_PUBLIC:
        return False
    if tags.get("service") in {"driveway", "parking_aisle"}:
        return foot in FOOT_PUBLIC
    if kind in LOCAL_WAYS:
        return True
    sidewalk = tags.get("sidewalk")
    if kind in LARGER_WAYS:
        return sidewalk != "separate" and (surveyed or foot in FOOT_PUBLIC or sidewalk in {"left", "right", "both", "yes"})
    return kind == "cycleway" and foot in FOOT_PUBLIC


def flags(tags):
    allowed = 3
    if tags.get("oneway:foot") in {"1", "yes", "true"}:
        allowed = 1
    if tags.get("oneway:foot") == "-1":
        allowed = 2
    return allowed | (STEPS_FLAG if tags.get("highway") == "steps" else 0)


def bicycle_flags(tags):
    kind, bike = tags.get("highway"), tags.get("bicycle")
    if bike in NO_BIKE or tags.get("locked") == "yes" or tags.get("indoor") == "yes":
        return 0
    if (not kind or tags.get("motorroad") == "yes"
            or kind in {"motorway", "motorway_link", "construction", "proposed", "busway"}):
        return 0
    explicit = bike in FOOT_PUBLIC or bike == "dismount"
    if not explicit and (tags.get("access") in RESTRICTED or tags.get("vehicle") in RESTRICTED
                         or tags.get("service") in {"driveway", "parking_aisle"}):
        return 0
    # A public pedestrian crossing can connect cycling streets at walking speed.
    crossing = kind == "footway" and tags.get("footway") == "crossing" and walkable(tags)
    ramp = kind == "steps" and tags.get("ramp:bicycle") == "yes"
    dismount = bike == "dismount" or ramp or (crossing and not explicit)
    if kind == "steps" and not dismount:
        return 0
    if kind not in BIKE_ROADS and not (explicit or crossing or ramp):
        return 0
    if dismount and not walkable(tags):
        return 0
    direction = tags.get("oneway:bicycle")
    if direction is None and not dismount:
        direction = tags.get("oneway", "yes" if tags.get("junction") in {"roundabout", "circular"} else "no")
    if direction is None:
        direction = tags.get("oneway:foot")
    allowed = 1 if direction in ONEWAY_FORWARD else 2 if direction == "-1" else 3
    if tags.get("bicycle:forward") in NO_BIKE:
        allowed &= ~1
    if tags.get("bicycle:backward") in NO_BIKE:
        allowed &= ~2
    if not allowed:
        return 0
    return allowed | (DISMOUNT_FLAG if dismount else 0) | (STEPS_FLAG if kind == "steps" else 0)


def bicycle_node_allowed(tags):
    bike = tags.get("bicycle")
    if bike in NO_BIKE or tags.get("locked") == "yes":
        return False
    return (bike in FOOT_PUBLIC or bike == "dismount"
            or (tags.get("access") not in RESTRICTED
                and tags.get("barrier") not in {"stile", "turnstile", "full-height_turnstile"}))


def inside_box(lat, lon, bounds=BBOX):
    return bounds[0] <= lon <= bounds[2] and bounds[1] <= lat <= bounds[3]


def osm_objects():
    objects = {}
    timestamps = set()
    archive = ROOT / "source" / "osm-tiles.zip"
    files = sorted((ROOT / "source").glob("osm-*.json"))
    if len(files) == 12:
        tiles = [json.loads(tile.read_text()) for tile in files]
    elif archive.exists():
        with ZipFile(archive) as saved:
            names = sorted(name for name in saved.namelist() if name.startswith("osm-") and name.endswith(".json"))
            if len(names) != 12:
                raise ValueError(f"Expected all 12 OSM tiles, found {len(names)}")
            tiles = [json.loads(saved.read(name)) for name in names]
    else:
        raise ValueError(f"Expected all 12 OSM tiles, found {len(files)}")
    for data in tiles:
        if data.get("osm3s", {}).get("timestamp_osm_base"):
            timestamps.add(data["osm3s"]["timestamp_osm_base"])
        for obj in data["elements"]:
            key = obj["type"], obj["id"]
            if key not in objects or obj.get("tags"):
                objects[key] = obj
    return objects, sorted(timestamps)


def bicycle_osm_objects(objects):
    archive = ROOT / "source" / "osm-bike-extension.zip"
    if not archive.exists():
        return objects, BBOX, []
    combined = objects.copy()
    timestamps = set()
    with ZipFile(archive) as saved:
        for name in sorted(saved.namelist()):
            tile = json.loads(saved.read(name))
            timestamps.add(tile["osm3s"]["timestamp_osm_base"])
            for obj in tile["elements"]:
                combined[obj["type"], obj["id"]] = obj
    return combined, BIKE_BBOX, sorted(timestamps)


def position(obj, nodes, ways):
    kind = obj["type"]
    if kind == "node":
        return nodes.get(obj["id"])
    refs = list(obj.get("nodes", []))
    if kind == "relation":
        for member in obj.get("members", []):
            if member.get("role") in {"outer", ""}:
                refs.extend(ways.get(member["ref"], {}).get("nodes", []))
    points = [nodes[ref] for ref in refs if ref in nodes]
    if not points:
        return None
    return ((min(a for a, _ in points) + max(a for a, _ in points)) / 2,
            (min(b for _, b in points) + max(b for _, b in points)) / 2)


def split_line(refs, nodes):
    runs, run = [], []
    for ref in refs:
        if ref in nodes:
            run.append(nodes[ref])
        else:
            if len(run) > 1:
                runs.append(run)
            run = []
    if len(run) > 1:
        runs.append(run)
    return runs


def build_network(nodes, ways, node_tags, bicycle=False):
    kept_nodes = {}
    output_coords, edges, water = [], [], []
    streets = {}

    def index(node_id):
        if node_id not in kept_nodes:
            kept_nodes[node_id] = len(output_coords)
            output_coords.append(nodes[node_id])
        return kept_nodes[node_id]

    def allowed_node(t):
        return (t.get("foot") not in RESTRICTED and t.get("locked") != "yes"
                and (t.get("access") not in RESTRICTED or t.get("foot") in FOOT_PUBLIC))

    node_allowed = bicycle_node_allowed if bicycle else allowed_node
    for way_id, obj in sorted(ways.items()):
        tags, refs = obj.get("tags", {}), obj.get("nodes", [])
        if not bicycle and tags.get("waterway") in {"river", "stream"} and tags.get("name") in {"도림천", "안양천", "신림천", "봉천천"}:
            water.extend(split_line(refs, nodes))
        if bicycle:
            tag_flags = bicycle_flags(tags)
        elif walkable(tags):
            tag_flags = flags(tags)
        elif way_id in SURVEYED_WALK_STRETCHES and walkable(tags, surveyed=True):
            start, end = SURVEYED_WALK_STRETCHES[way_id]
            if start not in refs or end not in refs:
                continue
            lo, hi = sorted([refs.index(start), refs.index(end)])
            refs, tag_flags = refs[lo:hi + 1], flags(tags)
        else:
            continue
        if not tag_flags:
            continue
        for left, right in zip(refs, refs[1:]):
            if (left == right or left not in nodes or right not in nodes
                    or not node_allowed(node_tags.get(left, {})) or not node_allowed(node_tags.get(right, {}))):
                continue
            t1, t2 = nodes[left], nodes[right]
            _, _, length = GEOD.inv(t1[1], t1[0], t2[1], t2[0])
            if length < 0.05:
                continue
            edges.append([index(left), index(right), round(length, 2), tag_flags])
            if tags.get("name") and inside_box(*t1):
                streets.setdefault(tags["name"], [tags["name"], *t1])
    return output_coords, edges, water, list(streets.values())


def read_rows(sheet):
    values = sheet.values
    header = next(values)
    return [dict(zip(header, row)) for row in values if row[0] is not None]


def workbook_facilities(file):
    w = load_workbook(file, data_only=True, read_only=True)
    entries = {}
    for item in read_rows(w["보행 출입구"]):
        if item["경로 계산 적용"] == "현재 통행 확인 후 적용" and isinstance(item["위도"], (int, float)) and isinstance(item["경도"], (int, float)):
            pairs = entries.setdefault(item["시설ID"], [])
            entrance = [item["위도"], item["경도"]]
            if entrance not in pairs:
                pairs.append(entrance)
    facilities = []
    for row in read_rows(w["시설목록"]):
        if row["위치 범위"] != "관악구" or not str(row["15분 분석 적용"]).startswith("기본 후보"):
            continue
        if not isinstance(row["위도"], (int, float)) or not isinstance(row["경도"], (int, float)):
            continue
        group, kind = EXCEL_CLASSES[row["대분류"]]
        point = [row["위도"], row["경도"]]
        gates = entries.get(row["시설ID"])
        facilities.append({
            "id": row["시설ID"], "name": row["시설명"], "group": group, "type": kind,
            "address": row["주소·위치"] or "", "point": point, "entrances": gates or [point],
            "detail": "기존 입구 기록 · 현재 통행 미확인" if gates else "시설 대표 위치 기준",
            "source": "P-실무 수집 자료",
        })
    w.close()
    return facilities


def medical_facilities(file):
    facilities = []
    if file is None:
        return facilities
    w = load_workbook(file, data_only=True, read_only=True)
    try:
        title = w["수집 범위와 출처"]["B24"].value
        date = re.search(r"_(\d{8})$", str(title))
        source = "건강보험심사평가원"
        if date:
            source += " · " + datetime.strptime(date[1], "%Y%m%d").date().isoformat() + " 기준"
        for row in read_rows(w["의료시설"]):
            point = [row["대표 위도"], row["대표 경도"]]
            if not all(isinstance(value, (int, float)) for value in point):
                raise ValueError(f"Missing medical coordinates for {row['시설ID']}")
            name = row["시설명"]
            facility = {
                "id": row["시설ID"], "name": name, "group": "health", "type": row["심평원 종별"],
                "address": row["주소"], "point": point, "entrances": [point],
                "detail": "시설 대표 위치 기준 · 출입구 미확인",
                "source": source, "sourceUrl": MEDICAL_URL,
            }
            if normalized_name(name) == normalized_name("H+양지병원"):
                facility.update(name="H+양지병원", aliases=[name, "에이치플러스 양지병원", "양지병원"])
            facilities.append(facility)
    finally:
        w.close()
    if len({f["id"] for f in facilities}) != len(facilities):
        raise ValueError("Duplicate HIRA facility IDs")
    return facilities


def normalized_name(name):
    key = re.sub(r"[^0-9a-z가-힣]", "", unicodedata.normalize("NFKC", name).casefold())
    key = re.sub(r"^(?:의료법인|재단법인|학교법인).*?(?:의료재단|재단|학원)", "", key)
    if key in {"h양지병원", "에이치플러스양지병원", "양지병원"}:
        return "에이치플러스양지병원"
    return key


def road_address(address):
    match = re.search(r"([가-힣0-9·]+(?:대로|로|길))\s*(\d+(?:-\d+)?)", address)
    return match.groups() if match else None


# Alternate source labels for the same kind of destination. A matching name is
# still required, so a park and its separately named playground stay separate.
POI_TYPE_EQUIVALENTS = {
    "주민센터": "행정기관",
    "운동시설": "생활체육", "운동장": "생활체육", "체육시설": "생활체육",
    "공연장": "공연·문화", "문화시설": "공연·문화",
    "공원": "공원·놀이터", "놀이터": "공원·놀이터",
    "시장": "시장·쇼핑센터", "쇼핑센터": "시장·쇼핑센터",
    "보육시설": "보육·유치원", "유치원": "보육·유치원",
    "의원·클리닉": "의원", "병원": "병원급", "종합병원": "병원급",
    "치과": "치과 진료", "치과의원": "치과 진료", "치과병원": "치과 진료",
    "제과점": "음식·카페", "카페": "음식·카페", "음식점": "음식·카페",
}
POI_CHAINS = re.compile(r"^(?:서울관악지역자활센터)?(지에스gs25|지에스25|gs25gs|gs25|씨유|cu|세븐일레븐|이마트24)")
POI_CHAIN_NAMES = {
    "지에스gs25": "gs25", "지에스25": "gs25", "gs25gs": "gs25", "씨유": "cu",
}
POI_GENERIC_NAMES = {normalized_name(kind) for _, kind in {*CLASSES.values(), *EXCEL_CLASSES.values()}}
POI_LARGE_TYPES = {"학교", "유치원", "도서관", "공원", "체육시설", "운동장", "종합병원", "병원", "치과병원"}
# Names or type labels differ in these reviewed records. Each pair represents
# one named site, based on its street address and location or institutional name.
POI_REVIEWED_PAIRS = {
    ("CCC-11620000006", "osm-way-468609672"),  # 새빛어린이집
    ("WEL-B1118", "osm-way-1151169305"),  # 상도지역아동복지센터
    ("SHP-MA010120220801286513", "HIRA-A1CED85541B23714"),  # 관악성모의원
    ("SHP-MA0101202307A0076313", "HIRA-C7D44EB1763C6498"),  # 서울영천손한의원
    ("SHP-MA010120220800973328", "osm-node-13784485818"),  # 그린수퍼
    ("HIRA-E6887166F4F7FCEA", "osm-way-469066776"),  # 정내과의원
    ("HIRA-0A978AA8C69EFF49", "osm-way-496108940"),  # 금천구보건소
    ("HIRA-C0BFAB8E3CDE6F7B", "osm-node-12466360097"),  # 방배보건지소
    ("HIRA-0911E80D1E45D96D", "osm-node-2104058788"),  # 방배제일병원
    ("HIRA-21E6AEF63FCEE102", "osm-way-439687813"),  # 관악서울대학교치과병원
    ("WEL-K1232", "CARE-KC201201"),  # 금천구 1호점 우리동네키움센터
    ("WEL-C0609727700", "WEL-C0609706618"),  # 상도1동 우리동네키움센터
    ("CARE-SC211002", "WEL-K1907"),  # 방배동 초등키움센터
    ("CARE-SC260901", "WEL-C0609777832"),  # 방배2동 초등키움센터
    ("CARE-GR210301", "WEL-K1318"),  # 구로파랑새나눔터 지역아동센터
    ("osm-node-368808590", "osm-node-368808597"),  # 우리들방사선과의원
    ("osm-node-5585735223", "osm-node-13805209954"),  # 한전아트센터
    ("osm-node-5271477923", "osm-node-12076553069"),  # 까사마야
}
POI_REVIEWED_KEYS = defaultdict(set)
for first_id, second_id in POI_REVIEWED_PAIRS:
    POI_REVIEWED_KEYS[first_id].add(second_id)
    POI_REVIEWED_KEYS[second_id].add(first_id)


def poi_identity(facility):
    name = normalized_name(facility["name"])
    group = facility["group"]
    kind = POI_TYPE_EQUIVALENTS.get(facility["type"], facility["type"])
    chain = POI_CHAINS.match(name) if group == "shopping" and kind in {"편의점", "마트"} else None
    if chain:
        brand = POI_CHAIN_NAMES.get(chain[1], chain[1])
        branch = name[chain.end():].removesuffix("지점").removesuffix("점")
        return ("chain", brand, branch)
    if name in POI_GENERIC_NAMES or len(name) < 2:
        return None
    return (group, kind, name.replace("행정복지센터", "주민센터") if kind == "행정기관" else name)


def same_poi(first, second, first_key, second_key):
    if first["id"] == second["id"] or second["id"] in POI_REVIEWED_KEYS.get(first["id"], ()):
        return True
    first_addr, second_addr = (facility.get("address") or "" for facility in (first, second))
    a, b = (road_address(value.replace("강남대대로", "강남대로")) for value in (first_addr, second_addr))
    if a and b and a != b:
        return False
    same_address = bool(a and a == b)
    if same_address:
        for pattern in (r"(?:지하\s*|지\s*)?\d+\s*층", r"\d+\s*호(?!점)"):
            left, right = (set(re.findall(pattern, value.replace(" ", ""))) for value in (first_addr, second_addr))
            if left and right and left.isdisjoint(right):
                return False
    lat, lon = first["point"]
    other_lat, other_lon = second["point"]
    distance = GEOD.inv(lon, lat, other_lon, other_lat)[2]
    if first_key and second_key and first_key[0] == second_key[0] == "chain":
        if first_key[1] != second_key[1]:
            return False
        branches = (first_key[2], second_key[2])
        if all(branches):
            return branches[0] == branches[1] and distance <= (55 if same_address else 15)
        return same_address and distance <= (15 if any(branches) else 8)
    if first_key is None or first_key != second_key:
        return False
    large = first["type"] in POI_LARGE_TYPES or second["type"] in POI_LARGE_TYPES
    if large and (same_address or first["source"] != second["source"]):
        return distance <= 180
    return distance <= (45 if same_address else 35 if large or first["source"] != second["source"] else 16)


def poi_priority(facility, key):
    recorded_gates = "accessRecords" in facility or facility["entrances"] != [facility["point"]]
    brand_only = bool(key and key[0] == "chain" and not key[2])
    return (
        not recorded_gates, not facility["id"].startswith("HIRA-"), facility["source"] == "OpenStreetMap",
        facility["type"] == "마트", brand_only, facility["id"].startswith(("osm-way-", "osm-relation-")),
    )


def merge_poi(primary, alternatives):
    result = primary.copy()
    aliases = list(dict.fromkeys(
        name for facility in (primary, *alternatives)
        for name in [facility["name"], *facility.get("aliases", [])] if name != primary["name"]
    ))
    if aliases:
        result["aliases"] = aliases
    # HIRA lists the shared campus address for this hospital. Use the mapped
    # building location when the retained entrance is still that fallback point.
    building = next((facility for facility in alternatives if facility["id"] == "osm-way-439687813"), None)
    if (primary["id"] == "HIRA-21E6AEF63FCEE102" and building
            and "accessRecords" not in primary and primary["entrances"] == [primary["point"]]):
        result["point"] = building["point"]
        result["entrances"] = building["entrances"]
        result["detail"] = building["detail"]
    records = list(primary.get("accessRecords", ()))
    entrances = list(result["entrances"])
    for facility in alternatives:
        for record in facility.get("accessRecords", ()):
            if record not in records:
                records.append(record)
        # Appending a representative marker would turn it into an invented gate.
        if entrances and facility["entrances"] != [facility["point"]]:
            for point in facility["entrances"]:
                if point not in entrances:
                    entrances.append(point)
    if records:
        result["accessRecords"] = records
    result["entrances"] = entrances
    return result


def deduplicate_facilities(data):
    facilities = [*data["facilities"], *data["bicycle"]["facilities"]]
    walk_count = len(data["facilities"])
    keys = [poi_identity(facility) for facility in facilities]
    buckets = defaultdict(list)
    clusters = []
    for index in sorted(range(len(facilities)), key=lambda index: poi_priority(facilities[index], keys[index])):
        facility, key = facilities[index], keys[index]
        identity = ("id", facility["id"])
        chain_address = None
        options = [*buckets[identity], *buckets.get(key, ())]
        if key and key[0] == "chain":
            address = road_address((facility.get("address") or "").replace("강남대대로", "강남대로"))
            if address:
                chain_address = ("chain-address", key[1], address)
                options.extend(buckets[chain_address])
        for other_id in POI_REVIEWED_KEYS.get(facility["id"], ()):
            options.extend(buckets[("id", other_id)])
        cluster = next((group for group in options if all(
            same_poi(facility, facilities[other], key, keys[other]) for other in group
        )), None)
        if cluster is None:
            cluster = []
            clusters.append(cluster)
        cluster.append(index)
        for bucket in (identity, key, chain_address):
            if bucket is not None and cluster not in buckets[bucket]:
                buckets[bucket].append(cluster)

    walking, bicycle = [], []
    for cluster in sorted(clusters, key=min):
        primary, *alternatives = (facilities[index] for index in cluster)
        facility = merge_poi(primary, alternatives) if alternatives else primary
        (walking if min(cluster) < walk_count else bicycle).append(facility)
    data["facilities"], data["bicycle"]["facilities"] = walking, bicycle


def read_survey(file):
    survey = {}
    if file is None:
        return survey
    w = load_workbook(file, data_only=True, read_only=True)
    try:
        for row in list(w["1단계 조사결과"].values)[3:]:
            if row and isinstance(row[0], int):
                survey[row[2]] = {"address": row[3], "hold": "· 제외" in str(row[11]), "records": []}
        for row in list(w["1단계 출입구 목록"].values)[3:]:
            if not row or not isinstance(row[0], int):
                continue
            _, name, label, purpose, lat, lon, status, *_ = row
            point = [lat, lon] if isinstance(lat, (int, float)) and isinstance(lon, (int, float)) else None
            usable = point is not None and status.startswith(("로드뷰 식별", "보행 접근점", "✅ 서울시 실측"))
            role = "reference" if not usable else "separate" if purpose in {"응급", "부속 건물"} else "default"
            survey[name]["records"].append({
                "name": label, "point": point, "status": status, "role": role,
            })
    finally:
        w.close()
    return survey


def integrate_survey(facilities, survey):
    matched = set()
    for facility in facilities:
        info = survey.get(facility["name"])
        if info is None or road_address(info["address"]) != road_address(facility["address"]):
            continue
        matched.add(facility["name"])
        records = info["records"]
        facility["accessRecords"] = records
        gates = [record["point"] for record in records if record["role"] == "default"]
        if info["hold"]:
            facility["entrances"] = []
            facility["detail"] = "시장 내부 이용 미확인 · 15분 시설 집계와 기본 길찾기 제외"
        elif gates:
            facility["entrances"] = gates
            facility["detail"] = "1단계 조사 진입점 기준 · 현재 개방 여부 확인 필요"
        else:
            facility["detail"] = "시설 대표 위치 기준 · 공용 출입구 미확인"
    if missing := survey.keys() - matched:
        raise ValueError("Survey facilities without an address match: " + ", ".join(sorted(missing)))


def without_matched_osm_medical(facilities, medical):
    existing = defaultdict(list)
    for facility in medical:
        for name in [facility["name"], *facility.get("aliases", [])]:
            existing[normalized_name(name)].append(facility)
    kept = []
    for facility in facilities:
        candidates = existing.get(normalized_name(facility["name"]), []) if facility["group"] == "health" else []
        lat, lon = facility["point"]
        candidates = [candidate for candidate in candidates
                      if (facility["type"] == "약국") == (candidate["type"] == "약국")]
        if any(GEOD.inv(lon, lat, candidate["point"][1], candidate["point"][0])[2] <= 120
               for candidate in candidates):
            continue
        kept.append(facility)
    return kept


def osm_pois(objects, nodes, ways, boundary, bounds=BBOX, outside_walk_area=False):
    facilities, addresses, labels = [], [], []
    duplicate = set()
    for (kind, oid), obj in sorted(objects.items()):
        tags = obj.get("tags", {})
        subtypes = [tags.get(key) for key in ("amenity", "healthcare", "shop", "leisure")]
        matched = next((key for key in subtypes if key in CLASSES), None)
        house, street = tags.get("addr:housenumber"), tags.get("addr:street") or tags.get("addr:place")
        name = tags.get("name:ko") or tags.get("name")
        label = tags.get("place") in {"neighbourhood", "suburb", "quarter"}
        subway = kind == "node" and tags.get("railway") == "subway_entrance"
        if not (matched or (house and street) or (label and name) or subway):
            continue
        point = position(obj, nodes, ways)
        if point is None or not inside_box(*point, bounds) or (outside_walk_area and inside_box(*point)):
            continue
        if house and street:
            addresses.append([f"{street} {house}", *point])
        if label and name:
            labels.append([name, *point])
        if subway:
            department = re.match(r"(.+?역)[\s(]*(\d+)번[\s]*출구", tags.get("description", ""))
            if department:
                addresses.append([f"{department[1]} {department[2]}번 출구", *point])
        if not matched or tags.get("access") in {"private", "no"}:
            continue
        # The local inventory covers these three facility classes inside Gwanak.
        if matched in {"park", "library", "marketplace"} and boundary.covers(Point(point[1], point[0])):
            continue
        group, type_name = CLASSES[matched]
        if not name:
            if group == "shopping" or matched in {"playground", "pitch", "park"}:
                continue
            name = type_name
        key = (name, type_name, *(round(x, 4) for x in point))
        if key in duplicate:
            continue
        duplicate.add(key)
        facilities.append({
            "id": f"osm-{kind}-{oid}", "name": name, "group": group, "type": type_name,
            "address": f"{street} {house}" if street and house else "", "point": point,
            "entrances": [point], "detail": "지도상 시설 위치 기준 · 출입구와 이용 조건 확인 필요",
            "source": "OpenStreetMap",
        })
    return facilities, addresses, labels


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("workbook", type=Path)
    parser.add_argument("boundary", type=Path)
    parser.add_argument("--medical", type=Path)
    parser.add_argument("--entrance-survey", type=Path)
    args = parser.parse_args()
    # The source sheets normally live alongside the project folder in P-실무.
    folder = args.workbook.resolve().parent.parent
    medical_file = args.medical or max(folder.glob("관악구_의료시설_데이터/*병의원_약국_*.xlsx"), default=None)
    survey_file = args.entrance_survey or next((path for path in folder.glob("*.xlsx")
        if unicodedata.normalize("NFC", path.name) == "1단계_조사결과.xlsx"), None)
    old_boundary = json.loads(args.boundary.read_text())
    boundary = next(f for f in old_boundary["features"] if f["properties"]["SIG_KOR_NM"] == "관악구")
    polygon = shape(boundary["geometry"])
    osm, dates = osm_objects()
    nodes = {oid: (value["lat"], value["lon"]) for (kind, oid), value in osm.items() if kind == "node"}
    ways = {oid: value for (kind, oid), value in osm.items() if kind == "way"}
    node_tags = {oid: value["tags"] for (kind, oid), value in osm.items() if kind == "node" and value.get("tags")}
    coords, edges, water, streets = build_network(nodes, ways, node_tags)
    supplemental, addresses, labels = osm_pois(osm, nodes, ways, polygon)
    collected = workbook_facilities(args.workbook)
    addresses.extend(streets)
    bike_osm, bike_bounds, bike_dates = bicycle_osm_objects(osm)
    bike_locations = nodes if bike_osm is osm else {
        oid: (value["lat"], value["lon"]) for (kind, oid), value in bike_osm.items() if kind == "node"
    }
    bike_ways = {oid: value for (kind, oid), value in bike_osm.items() if kind == "way"}
    bike_node_tags = {oid: value["tags"] for (kind, oid), value in bike_osm.items() if kind == "node" and value.get("tags")}
    bike_nodes, bike_edges, _, _ = build_network(bike_locations, bike_ways, bike_node_tags, bicycle=True)
    more_facilities, more_addresses, more_labels = osm_pois(
        bike_osm, bike_locations, bike_ways, polygon, bike_bounds, outside_walk_area=True
    )
    medical = medical_facilities(medical_file)
    integrate_survey([*collected, *medical], read_survey(survey_file))
    supplemental = without_matched_osm_medical(supplemental, medical)
    more_facilities = without_matched_osm_medical(more_facilities, medical)
    local_medical = [f for f in medical if inside_box(*f["point"])]
    extra_medical = [f for f in medical if not inside_box(*f["point"]) and inside_box(*f["point"], bike_bounds)]
    result = {
        "bounds": BBOX, "nodes": coords, "edges": edges, "water": water, "labels": labels,
        "boundary": boundary["geometry"], "facilities": [*collected, *local_medical, *supplemental], "addresses": addresses,
        "start": [37.4839982, 126.9292359], "osmDates": dates,
        "boundarySource": "주소정보 서울시 자치구 경계(2015)",
        "bicycle": {
            "bounds": bike_bounds, "nodes": bike_nodes, "edges": bike_edges, "osmDates": bike_dates,
            "facilities": [*extra_medical, *more_facilities], "addresses": more_addresses, "labels": more_labels,
        },
    }
    deduplicate_facilities(result)
    output = ROOT / "dist" / "map-data.js"
    output.write_text("window.GWANAK_DATA = " + json.dumps(result, ensure_ascii=False, separators=(",", ":")) + ";\n")
    print(len(coords), "nodes,", len(edges), "segments,", len(addresses), "address references")
    print(len(bike_nodes), "bicycle nodes,", len(bike_edges), "bicycle segments,", len(more_facilities), "extra OSM facilities")
    print(len(collected), "collected facilities,", len(supplemental), "OSM facilities")
    print(len(local_medical) + len(extra_medical), "HIRA facilities,", sum("accessRecords" in f for f in result["facilities"]), "surveyed facilities")
    print(Counter(p["group"] for p in result["facilities"]))


if __name__ == "__main__":
    main()
