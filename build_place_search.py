"""Build the Gwanak place-name index from public addresses, complexes and OSM."""

import argparse
from collections import Counter, defaultdict
import csv
import json
from pathlib import Path
import re
import unicodedata

from pyproj import Transformer
from shapely import LineString, MultiPolygon, Point, Polygon, STRtree
from shapely.geometry import shape
from shapely.ops import polygonize, transform, unary_union

from build_data import ROOT, bicycle_osm_objects, osm_objects, position


def read_js(name):
    text = (ROOT / 'dist' / name).read_text()
    return json.loads(text.split(' = ', 1)[1].strip().removesuffix(';'))


def csv_rows(file):
    with file.open('rb') as stream:
        prefix = stream.read(4096)
    encoding = 'utf-8-sig'
    try:
        prefix.decode(encoding, errors='strict')
    except UnicodeDecodeError as error:
        if error.start < len(prefix) - 3:
            encoding = 'cp949'
    with file.open(encoding=encoding, newline='') as stream:
        yield from csv.DictReader(stream)


def key(name):
    return re.sub(r'[\s·.,()\-]', '', unicodedata.normalize('NFC', name or '')).lower()


def street_only(address):
    return re.sub(r'^\s*서울(?:특별시)?\s+관악구\s+', '', address or '').strip()


def land_address(address):
    match = re.search(r'([가-힣]+동)\s+(산\s*)?(\d+(?:-\d+)?)', street_only(address))
    if not match:
        return ''
    dong, mountain, number = match.groups()
    return dong + ' ' + ('산 ' if mountain else '') + number


def read_inputs(registry, gwanak, reb):
    parcels = read_js('parcel-data.js')
    lots = {}
    by_lot_name = {}
    for parcel in parcels:
        polygons = parcel['polygons']
        if not polygons:
            continue
        polygon = MultiPolygon([Polygon(rings[0], rings[1:]) for rings in polygons if rings and len(rings[0]) >= 4])
        point = polygon.representative_point()
        if not point.is_empty:
            latlon = [round(point.y, 7), round(point.x, 7)]
            lots[parcel['pnu']] = latlon
            by_lot_name[parcel['address']] = latlon
    records = {}
    registry_names = []
    for row in csv_rows(registry):
        lot = land_address(row['대지위치'])
        latlon = by_lot_name.get(lot)
        main = (row['새주소주지번'] or '').strip()
        road = (row['새주소도로코드명'] or '').strip()
        if not latlon or not road or not main.isdigit():
            continue
        sub = (row['새주소부지번'] or '').strip()
        address = road + ' ' + str(int(main)) + ('-' + str(int(sub)) if sub.isdigit() and int(sub) else '')
        records.setdefault(address, {'name': address, 'address': address, 'point': latlon,
                                     'kind': '도로명주소', 'aliases': [lot]})
        name = (row['동명'] or '').strip()
        generic = re.fullmatch(r'(?:제?\s*(?:[A-Za-z0-9]+|[가-힣]{1,2})\s*동|주건축물|부속건축물|본관|별관|상가|관리사무소|경비실|[0-9A-Z]+)', name)
        if len(name) >= 3 and not generic and not name.endswith(('호', '층')):
            registry_names.append({'name': name, 'address': address, 'point': latlon, 'kind': '등록 건물',
                                   'aliases': [], 'byLot': lot})
    complexes = []
    road_points = {key(address): place['point'] for address, place in records.items()}

    def road_point(address):
        for part in re.split(r'\s*[/+]\s*', address):
            cleaned = re.sub(r'\([^)]*\)', '', part)
            if key(cleaned) in road_points:
                return road_points[key(cleaned)]
        return None

    for row in csv_rows(gwanak):
        name = next((value.strip() for column, value in row.items()
                     if column and ('아파트명' in column or '단지명' in column) and value), '')
        address = next((street_only(value) for column, value in row.items()
                        if column and ('새주소' in column or '도로명주소' in column) and value), '')
        lot = next((land_address(value) for column, value in row.items() if column and value and '지번' in column), '')
        if not lot:
            dong = next((value.strip() for column, value in row.items() if column and value and '동명' in column), '')
            number = next((value.strip() for column, value in row.items() if column and value and '지번' in column), '')
            lot = land_address(dong + ' ' + number)
        if name:
            complexes.append({'name': name, 'address': address, 'kind': '아파트 단지', 'aliases': [],
                              'point': by_lot_name.get(lot) or road_point(address), 'lot': lot})
    for row in csv_rows(reb):
        pnu = (row.get('필지고유번호') or '').strip()
        if not pnu.startswith('11620'):
            continue
        names = [row.get('단지명_' + source, '').strip() for source in ('도로명주소', '건축물대장', '공시가격')]
        names = list(dict.fromkeys(name for name in names if name and name not in ('없음', '미상', '미기재', '-')))
        if not names:
            continue
        address = street_only(row.get('도로명주소'))
        lot = land_address(row.get('주소'))
        latlon = lots.get(pnu) or by_lot_name.get(lot) or road_point(address)
        kind = '아파트 단지' if (row.get('단지종류') or '').strip() == '1' else '공동주택'
        complexes.append({'name': names[0], 'address': address, 'point': latlon, 'kind': kind,
                          'aliases': names[1:], 'lot': lot})
    return records, registry_names, complexes


def projected(point, project):
    return project(point[1], point[0])


def ground_edges(osm):
    coords = {oid: (round(obj['lat'], 7), round(obj['lon'], 7))
              for (kind, oid), obj in osm.items() if kind == 'node'}
    pairs = set()
    allowed = {'footway', 'path', 'pedestrian', 'service', 'residential', 'living_street', 'unclassified', 'cycleway'}
    for (kind, _), obj in osm.items():
        if kind != 'way':
            continue
        tags = obj.get('tags', {})
        if (tags.get('highway') not in allowed or tags.get('bridge', 'no') != 'no' or tags.get('tunnel', 'no') != 'no'
                or tags.get('layer', '0') not in ('0', '+0', '-0') or tags.get('indoor') == 'yes'
                or tags.get('access') in {'no', 'private', 'permit', 'destination', 'customers'}
                or tags.get('service') in {'parking_aisle', 'driveway'}):
            continue
        for a, b in zip(obj['nodes'], obj['nodes'][1:]):
            if a in coords and b in coords:
                pairs.add((coords[a], coords[b]))
                pairs.add((coords[b], coords[a]))
    return pairs


def main_component(nodes, edges, stairs):
    parents = list(range(len(nodes)))

    def root(i):
        while parents[i] != i:
            parents[i] = parents[parents[i]]
            i = parents[i]
        return i

    for a, b, _, flags in edges:
        if not stairs or not flags & 4:
            parents[root(a)] = root(b)
    parts = [root(i) for i in range(len(nodes))]
    largest = Counter(parts).most_common(1)[0][0]
    return parts, largest


def build_crossing_index(profile, ground, project, stairs):
    nodes, edges = profile['nodes'], profile['edges']
    parts, core = main_component(nodes, edges, stairs)
    lines = []
    for a, b, _, flags in edges:
        if parts[a] != core or flags & 4 or (tuple(nodes[a]), tuple(nodes[b])) not in ground:
            continue
        lines.append(LineString([projected(nodes[a], project), projected(nodes[b], project)]))
    return STRtree(lines)


def crossing_points(polygon, index, inverse):
    hits = []
    for i in index.query(polygon, predicate='crosses'):
        edge = index.geometries[i]
        if edge.intersection(polygon).length < .25 or edge.difference(polygon).length < .25:
            continue
        crossing = edge.intersection(polygon.boundary)
        points = [crossing] if crossing.geom_type == 'Point' else list(getattr(crossing, 'geoms', []))
        for point in points:
            if point.geom_type != 'Point':
                continue
            lon, lat = inverse(point.x, point.y)
            hits.append((round(lat, 7), round(lon, 7)))
    return list(dict.fromkeys(hits))


def osm_places(data, raw):
    extended, _, _ = bicycle_osm_objects(raw)
    nodes = {oid: (obj['lat'], obj['lon']) for (kind, oid), obj in raw.items() if kind == 'node'}
    ways = {oid: obj for (kind, oid), obj in raw.items() if kind == 'way'}
    bounds = shape(data['boundary'])
    project = Transformer.from_crs(4326, 5179, always_xy=True).transform
    inverse = Transformer.from_crs(5179, 4326, always_xy=True).transform
    foot_ground = ground_edges(raw)
    bike_ground = ground_edges(extended)
    indices = {name: build_crossing_index(profile, ground, project, stairs)
               for name, profile, ground, stairs in [('foot', data, foot_ground, False),
                    ('stairs', data, foot_ground, True), ('bicycle', data['bicycle'], bike_ground, True)]}
    category = {'amenity': '지도 장소', 'shop': '상점', 'tourism': '관광·숙박', 'office': '사무시설',
                'leisure': '문화·여가', 'railway': '철도·지하철', 'public_transport': '교통시설',
                'natural': '자연 지명', 'historic': '역사 장소', 'place': '지명', 'building': '건물'}
    places = []
    for (kind, oid), obj in raw.items():
        tags = obj.get('tags', {})
        name = (tags.get('name:ko') or tags.get('name') or '').strip()
        if not name or len(name) > 100 or re.fullmatch(r'\d+\s*(?:동|호)?', name):
            continue
        bus_stop = tags.get('highway') == 'bus_stop'
        group = '교통시설' if bus_stop else next((value for tag, value in category.items() if tags.get(tag)), None)
        residential = tags.get('landuse') == 'residential' or tags.get('building') == 'apartments'
        if not group and not residential:
            continue
        point = position(obj, nodes, ways)
        if point is None or not bounds.covers(Point(point[1], point[0])):
            continue
        street = tags.get('addr:street')
        number = tags.get('addr:housenumber')
        address = f'{street} {number}' if street and number else ''
        aliases = (tags.get('alt_name', '') + ';' + tags.get('old_name', '')).split(';')
        if bus_stop and not name.endswith('정류장'):
            aliases.append(name + ' 정류장')
        if tags.get('railway') in ('station', 'halt') and not name.endswith('역'):
            aliases.append(name + '역')
        info = {'name': name, 'address': address, 'point': [round(x, 7) for x in point],
                'kind': '공동주택' if residential else group,
                'aliases': [a.strip() for a in aliases if a.strip() and a.strip() != name],
                'osm': f'{kind}/{oid}'}
        refs = obj.get('nodes', [])
        if residential and len(refs) >= 4 and refs[0] == refs[-1] and all(ref in nodes for ref in refs):
            polygon = Polygon([(nodes[ref][1], nodes[ref][0]) for ref in refs])
            if polygon.is_valid:
                inside = polygon.representative_point()
                info['point'] = [round(inside.y, 7), round(inside.x, 7)]
                area = transform(project, polygon)
                if area.area >= 1500 and tags.get('landuse') == 'residential':
                    info['entrances'] = {mode: crossing_points(area, index, inverse) for mode, index in indices.items()}
        places.append(info)
    return places


def names(place):
    found = [place['name'], *place.get('aliases', [])]
    if place['kind'] in ('아파트 단지', '공동주택'):
        found.extend([re.sub(r'\s*아파트$', '', name) for name in found if name.endswith('아파트')])
    return {key(name) for name in found if name}


def merged_index(osm, addresses, registry_names, complexes, known_pois):
    pool = defaultdict(list)
    for place in osm:
        if place['kind'] == '공동주택':
            for name in names(place):
                pool[name].append(place)
    official = []
    used = set()
    for row in complexes:
        for choice in official:
            same_address = bool(row.get('address')) and row['address'] == choice['address']
            same_lot = bool(row.get('lot')) and row['lot'] == choice.get('lot')
            if (same_address or same_lot) and names(choice) & names(row):
                choice['aliases'] = list(dict.fromkeys([*choice['aliases'], row['name'], *row['aliases']]))
                break
        else:
            official.append(row)
    for row in official:
        matched = {item['osm']: item for name in names(row) for item in pool[name]}
        candidates = list(matched.values())
        if row['address']:
            candidates = [item for item in candidates if item['address'] == row['address']] or candidates
        if len(candidates) > 1 and row.get('point'):
            candidates = [item for item in candidates if Point(item['point']).distance(Point(row['point'])) < .002]
        if len(candidates) == 1:
            item = candidates[0]
            nearby = not row.get('point') or Point(item['point']).distance(Point(row['point'])) < .004
            if not nearby or item['osm'] in used:
                continue
            row['point'] = item['point']
            row['entrances'] = item.get('entrances', {})
            row['aliases'] = list(dict.fromkeys([*row['aliases'], item['name'], *item['aliases']]))
            if re.search(r'\d+\s*(?:단지|차)', item['name']) and key(item['name']) in names(row):
                row['aliases'].append(row['name'])
                row['name'] = item['name']
            row['osm'] = item['osm']
            used.add(item['osm'])
    official = [row for row in official if row['point']]
    known = defaultdict(list)
    for place in known_pois:
        known[key(place['name'])].append(place['point'])
    for place in official:
        known[key(place['name'])].append(place['point'])
    results = [*official]
    for place in [*osm, *registry_names, *addresses.values()]:
        if place.get('osm') in used:
            continue
        identity = key(place['name'])
        if any(Point(p).distance(Point(place['point'])) < .00035 for p in known[identity]):
            continue
        known[identity].append(place['point'])
        results.append(place)
    for place in results:
        place.pop('lot', None)
        place.pop('byLot', None)
        if place.get('entrances'):
            place['entrances'] = {mode: points for mode, points in place['entrances'].items() if points}
    return results, len(official)


def place_grid_overlaps(places, facilities, raw, population):
    project = Transformer.from_crs(4326, 5179, always_xy=True).transform
    inhabited = [row for row in population['features'] if (row['properties']['population'] or 0) > 0]
    cells = [transform(project, shape(row['geometry'])) for row in inhabited]
    tree = STRtree(cells)

    def way_coords(way):
        nodes = [raw.get(('node', ref)) for ref in way.get('nodes', [])]
        if len(nodes) >= 2 and all(nodes):
            return [(node['lon'], node['lat']) for node in nodes]
        return []

    def footprint(kind, obj):
        tags = obj.get('tags', {})
        if tags.get('area') == 'no':
            return None
        if kind == 'way':
            areal = ('amenity', 'building', 'landuse', 'leisure', 'office', 'shop', 'tourism')
            if tags.get('area') != 'yes' and not any(tags.get(key) for key in areal):
                return None
            coords = way_coords(obj)
            return Polygon(coords) if len(coords) >= 4 and coords[0] == coords[-1] else None
        if tags.get('type') != 'multipolygon':
            return None
        rings = defaultdict(list)
        for member in obj.get('members', []):
            role = member['role'] or 'outer'
            if member['type'] != 'way' or role not in ('outer', 'inner'):
                continue
            coords = way_coords(raw.get(('way', member['ref']), {}))
            if not coords:
                return None
            rings[role].append(LineString(coords))
        outer = unary_union(list(polygonize(rings['outer'])))
        inner = unary_union(list(polygonize(rings['inner'])))
        return outer.difference(inner) if outer.is_valid and inner.is_valid else None

    keys = {place['osm'] for place in places if place.get('osm', '').startswith(('way/', 'relation/'))}
    for facility in facilities:
        match = re.fullmatch(r'osm-(way|relation)-(\d+)', facility['id'])
        if match:
            keys.add('/'.join(match.groups()))
    result = {}
    for key in sorted(keys):
        kind, identifier = key.split('/')
        obj = raw.get((kind, int(identifier)))
        polygon = footprint(kind, obj) if obj else None
        if polygon is None or polygon.is_empty or not polygon.is_valid:
            continue
        polygon = transform(project, polygon)
        hits = []
        for idx in tree.query(polygon, predicate='intersects'):
            area = cells[idx].intersection(polygon).area
            if area > 0.01:
                cell = inhabited[idx]['properties']
                # Ignore sub-metre reprojection noise when otherwise tied.
                hits.append((-round(area), -cell['population'], cell['grid_id']))
        result[key] = [grid_id for _, _, grid_id in sorted(hits)]
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('registry', type=Path)
    parser.add_argument('gwanak', type=Path)
    parser.add_argument('reb', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    data = read_js('map-data.js')
    raw, _ = osm_objects()
    addresses, buildings, complexes = read_inputs(args.registry, args.gwanak, args.reb)
    places = osm_places(data, raw)
    facilities = data['facilities'] + data['bicycle']['facilities']
    known = facilities.copy()
    known.extend({'name': name, 'point': [lat, lon]} for name, lat, lon in data['addresses'] + data['bicycle']['addresses'])
    results, official = merged_index(places, addresses, buildings, complexes, known)
    overlaps = place_grid_overlaps(results, facilities, raw, read_js('population-data.js'))
    args.output.write_text('// Search-only places from official public registers and OpenStreetMap.\n'
                           + 'window.GWANAK_SEARCH_PLACES = '
                           + json.dumps(results, ensure_ascii=False, separators=(',', ':')) + ';\n'
                           + '// Inhabited cells ranked by footprint overlap, then by population.\n'
                           + 'window.GWANAK_PLACE_GRIDS = '
                           + json.dumps(overlaps, ensure_ascii=False, separators=(',', ':')) + ';\n')
    print('New search entries:', len(results), dict(Counter(p['kind'] for p in results)))
    print('Official housing records located:', official, 'from', len(complexes), 'source rows')
    print('OSM entrances by mode:', {m: sum(bool(v.get('entrances', {}).get(m)) for v in results)
                                    for m in ('foot', 'stairs', 'bicycle')})


if __name__ == '__main__':
    main()
