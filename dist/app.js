'use strict';

const data = window.GWANAK_DATA;
const populationData = window.GWANAK_POPULATION;
const walkGridApproaches = window.GWANAK_GRID_WALK_ACCESS ?? {};
const stairFreeGridApproaches = Object.fromEntries(
  Object.entries(walkGridApproaches).filter(([, path]) => path.stairsFree)
);
const bicycleGridApproaches = window.GWANAK_GRID_BICYCLE_ACCESS;
const walkVolume = window.GWANAK_WALK_VOLUME;
const recommendationData = window.GWANAK_RECOMMENDATION_DATA;
const candidateData = window.CandidateEvidence.create(walkVolume);
const routing = window.WalkRouting;
const byId = id => document.getElementById(id);
const status = byId('mapStatus');

if (!data) {
  status.hidden = false;
  status.textContent = '지도 데이터 파일을 찾을 수 없습니다. 저장한 폴더 전체를 함께 열어 주세요.';
  throw new Error('Missing map-data.js');
}

const walkGradeData = window.GWANAK_WALK_GRADES;
const walkGrades = Array.isArray(walkGradeData?.grades)
  && walkGradeData.grades.length === data.edges.length
  && walkGradeData.signature === routing.networkSignature(data.nodes, data.edges)
  ? walkGradeData.grades : undefined;
const WALK_ELEVATION_NOTE = '관악구 안은 5m 격자, 구 밖은 보정한 AWS 약 30m 표고를 사용해요.';
byId('walkSlopeNote').textContent = walkGrades
  ? `구간별 오르막·내리막을 반영해 도보시간을 추정해요. ${WALK_ELEVATION_NOTE}`
  : '현재 도로망에 맞는 경사 자료가 없어 일정한 보행 속도로 계산해요.';

const COLORS = {
  shopping: '#925522', health: '#a13e55', education: '#4765a6',
  culture: '#07806b', civic: '#6b5190',
};
const HOSPITAL_CARE_LABEL = '병원급 진료';
const PARK_PLAYGROUND = ['공원·놀이터', ['공원', '놀이터'], true];
const DEFAULT_SCENARIO_TYPE = 'hospital-care';
// A third entry prioritizes the service type in the public-service diagnosis.
const COVERAGE_CATEGORIES = [
  { id: 'shopping', label: '상업', services: [
    ['시장', ['시장']],
    ['장보기', ['마트', '식료품점', '채소·과일가게']],
    ['편의점', ['편의점']],
  ] },
  { id: 'health', label: '의료', services: [
    ['의원급 진료', ['의원', '의원·클리닉', '치과', '치과의원', '한의원']],
    [HOSPITAL_CARE_LABEL, ['병원', '종합병원', '상급종합', '상급종합병원']],
    ['약국', ['약국']],
    ['보건소·보건지소', ['보건소', '보건지소'], true],
  ] },
  { id: 'education', label: '교육·보육', services: [
    ['학교', ['학교']],
    ['어린이집·유치원', ['보육시설', '유치원']],
    ['아동 돌봄', ['돌봄시설']],
  ] },
  { id: 'culture', label: '문화·여가', services: [
    PARK_PLAYGROUND,
    ['도서관', ['도서관'], true],
    ['문화시설', ['문화시설'], true],
    ['생활체육', ['체육시설', '운동장'], true],
  ] },
  { id: 'civic', label: '행정·복지', services: [
    ['주민센터·행정기관', ['주민센터', '행정기관'], true],
    ['복지시설', ['복지시설'], true],
    ['경찰시설', ['경찰시설'], true],
    ['우체국', ['우체국'], true],
  ] },
];
const COVERAGE_MAP_TYPES = new Map(COVERAGE_CATEGORIES.flatMap(({ id, services }) =>
  services.flatMap(service => service === PARK_PLAYGROUND
    ? [['공원', ['공원']], ['놀이터', ['놀이터']]] : [service]).map(service => {
    const [label, facilityTypes] = service;
    return [label, { id: 'map:' + label, label, group: id, facilityTypes, services: [service] }];
  })));
function scenarioTypeFor(label) {
  return label === HOSPITAL_CARE_LABEL ? DEFAULT_SCENARIO_TYPE : label;
}
const SCENARIO_FACILITY_TYPES = new Map(Array.from(COVERAGE_MAP_TYPES, ([label, service]) =>
  [scenarioTypeFor(label), service]));
SCENARIO_FACILITY_TYPES.set(PARK_PLAYGROUND[0], {
  label: PARK_PLAYGROUND[0], group: 'culture', facilityTypes: PARK_PLAYGROUND[1],
});
const FACILITY_SERVICE_LABELS = new Map(Array.from(COVERAGE_MAP_TYPES.values()).flatMap(({ label, group, facilityTypes }) =>
  facilityTypes.map(type => [group + '/' + type, label])));

function facilityServiceLabel({ group, type }) {
  return FACILITY_SERVICE_LABELS.get(group + '/' + type) ?? type;
}
const MAX_TIME = 900;
const BASEMAP_STYLE = 'https://tiles.openfreemap.org/styles/positron';
const BASEMAP_CREDITS = '© <a href="https://openfreemap.org/" target="_blank" rel="noopener">OpenFreeMap</a> · © <a href="https://openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a>';
const GATE_SNAP_M = 45;
const ORIGIN_SNAP_M = 75;
const POPULATION_CREDITS = '<a href="https://www.arcgis.com/home/item.html?id=47b0b8581930411a844f9352e633f8c0" target="_blank" rel="noopener">SGIS 인구 · 한국에스리</a>';
const POPULATION_BANDS = [
  { min: 1000, label: '1,000명 이상', color: '#383477', opacity: .62 },
  { min: 500, label: '500–999명', color: '#5b57a1', opacity: .53 },
  { min: 100, label: '100–499명', color: '#7779ba', opacity: .44 },
  { min: 1, label: '1–99명', color: '#a4a9d7', opacity: .38 },
  { min: 0, label: '0명', color: '#dce4fb', opacity: .23 },
  { label: '값 없음', color: '#c2c8ce', opacity: .13 },
];
const GRID_ACCESS_STYLES = {
  reached: { label: '15분 이내', color: '#24665d', fillColor: '#66b4a7', fillOpacity: .52 },
  gap: { label: '15분 내 수록 시설 없음', color: '#913c2a', fillColor: '#e88367', fillOpacity: .63 },
  unknown: { label: '시설 경로 산출 불가', color: '#685a84', fillColor: '#c7bdd8', fillOpacity: .50 },
  unlinked: { label: '도로망 연결 미확인', color: '#59616c', fillColor: '#aeb5bf', fillOpacity: .48, dashArray: '3 3' },
  one: { label: '후보 1 신규 도달', color: '#8d6700', fillColor: '#ffda4c', fillOpacity: .66, weight: 2 },
  two: { label: '후보 2 신규 도달', color: '#a64818', fillColor: '#f58a48', fillOpacity: .62, weight: 2 },
  shared: { label: '두 후보 공통', color: '#9b4a19', fillColor: '#ffe283', fillOpacity: .71, weight: 2 },
};
const WALK_CREDITS = 'CAMUS Lab · 보행 추정 통행';
const WALK_BANDS = [
  { min: 6000, label: '6,000건 이상', color: '#661639', weight: 5.4, dash: [] },
  { min: 2000, label: '2,000–5,999건', color: '#c21f60', weight: 3.8, dash: [13, 8] },
  { min: 500, label: '500–1,999건', color: '#d4509d', weight: 2.8, dash: [5, 6] },
  { min: 1, label: '1–499건', color: '#9a748a', weight: 2, dash: [0.5, 5.5] },
];
const WALK_OPACITY = .92;
const bicycleData = routing.withBicycleWalkLinks(data.bicycle, window.GWANAK_BICYCLE_WALK_LINKS ?? []);
const profiles = {
  foot: { name: '도보', label: '평지 기준 보행 속도', min: 0.8, max: 1.8, step: 0.1, digits: 1, unit: 'm/s', data },
  bicycle: { name: '자전거', label: '자전거 속도', min: 8, max: 15, step: 0.05, digits: 2, unit: 'km/h', data: bicycleData },
};
const scenarioStyles = {
  current: { label: '현재', color: '#536473', dashArray: '7 7' },
  one: { label: '후보 1', color: '#d8a60b' },
  two: { label: '후보 2', color: '#a24c17' },
};
function mapBounds([west, south, east, north]) {
  return L.latLngBounds([south, west], [north, east]);
}
const walkingBounds = mapBounds(data.bounds);
const bicycleBounds = mapBounds(data.bicycle.bounds);
const map = L.map('map', {
  zoomControl: false, preferCanvas: true, minZoom: 12, maxZoom: 19,
  maxBounds: walkingBounds.pad(0.16), maxBoundsViscosity: 0.75,
});
L.control.zoom({ position: 'topright' }).addTo(map);
map.attributionControl.setPrefix(false);
map.attributionControl.addAttribution('© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> · <a href="https://github.com/southkorea/seoul-maps#sources" target="_blank" rel="noopener">행정 경계</a>');
function canvasInPane(name, zIndex, padding) {
  const pane = map.createPane(name);
  pane.style.zIndex = zIndex;
  return L.canvas({ pane: name, padding }).addTo(map);
}
const base = canvasInPane('savedRoads', 320, 0.35);
const boundaryRenderer = canvasInPane('districtBoundary', 370, 0.35);
const overlay = canvasInPane('routes', 410, 0.35);
const pinRenderer = canvasInPane('facilities', 440, 0.2);
const fallback = L.layerGroup().addTo(map);
let basemapReady = false;
const roads = data.edges.map(([u, v]) => [data.nodes[u], data.nodes[v]]);
const roadStyle = { renderer: base, color: '#a0b4b8', opacity: .62, weight: 1.15, interactive: false };
const walkingRoads = L.polyline(roads, roadStyle).addTo(fallback);
let bicycleRoads;
L.polyline(data.water, { renderer: base, color: '#7db8d2', opacity: .8, weight: 3.5, interactive: false }).addTo(fallback);
const district = L.geoJSON(data.boundary, {
  renderer: boundaryRenderer, color: '#1d5063', weight: 2.2, dashArray: '7 5', fill: false, interactive: false,
}).addTo(map);
const labels = L.layerGroup().addTo(map);
const paths = L.layerGroup().addTo(map);
const pins = L.layerGroup().addTo(map);
const endpoints = L.layerGroup().addTo(map);
const analysisLayer = L.layerGroup().addTo(map);
const gridTooltip = L.tooltip({ direction: 'bottom', offset: [0, 12], className: 'selected-map-tooltip' });
let analysisRenderer;
let analysisByGrid = new Map();
let cachedGridCells;
let hasPopulationCredits = false;

function textNode(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function people(count) {
  return count.toLocaleString('ko-KR') + '명';
}

function populationFigure(count, prefix = '') {
  const figure = textNode('strong', '', 'population-figure');
  figure.append(textNode('span', prefix + count.toLocaleString('ko-KR'), 'population-digits'), '명');
  return figure;
}

function walkPeriod() {
  if (!walkVolume) return '';
  const date = value => [value.slice(0, 4), value.slice(4, 6), value.slice(6, 8)].join('.');
  return date(walkVolume.days[0]) + '–' + date(walkVolume.days.at(-1));
}

function walkName(link) {
  return link.name || '도로 구간 ' + link.id;
}

function syncBaseMap() {
  const overlays = ['gridMap', 'walkMap'].some(id => byId(id).getAttribute('aria-pressed') === 'true');
  byId('baseMap').setAttribute('aria-pressed', String(!overlays));
}

function pointerWalkLink(point) {
  if (byId('walkMap').getAttribute('aria-pressed') !== 'true') return null;
  const pixel = map.latLngToContainerPoint(point).add([8, 0]);
  const radius = map.distance(point, map.containerPointToLatLng(pixel));
  return candidateData.nearbyWalk([point.lat, point.lng], radius)
    ?.sort((a, b) => a.distanceM - b.distanceM || b.trips - a.trips)[0] || null;
}

function getGridCells() {
  return cachedGridCells ??= (populationData?.features || []).map(({ geometry, properties }) => {
    const ring = L.GeoJSON.coordsToLatLngs(geometry.coordinates[0].slice(0, -1));
    const bounds = L.latLngBounds(ring);
    const { lat, lng } = bounds.getCenter();
    return { ...properties, ring, bounds, point: [lat, lng] };
  });
}

function syncGridCredits() {
  const visible = analysisByGrid.size > 0 || byId('gridMap').getAttribute('aria-pressed') === 'true';
  if (visible === hasPopulationCredits) return;
  if (visible) map.attributionControl.addAttribution(POPULATION_CREDITS);
  else map.attributionControl.removeAttribution(POPULATION_CREDITS);
  hasPopulationCredits = visible;
}

function overlapStripes([a, b, c, d]) {
  const along = (start, end, fraction) => [
    start.lat + (end.lat - start.lat) * fraction,
    start.lng + (end.lng - start.lng) * fraction,
  ];
  return [[a, c], ...[1 / 3, 2 / 3].flatMap(fraction => [
    [along(b, a, fraction), along(b, c, fraction)],
    [along(d, a, fraction), along(d, c, fraction)],
  ])];
}

function showGridAnalysis(title = '', rows = [], kinds = []) {
  analysisLayer.clearLayers();
  gridTooltip.remove();
  gridTooltip.setContent('');
  analysisByGrid = new Map(rows.map(row => [row.cell.grid_id, row]));
  syncGridCredits();
  const legend = byId('analysisLegend');
  legend.hidden = rows.length === 0;
  if (!rows.length) return;

  analysisRenderer ??= canvasInPane('gridAnalysis', 361, .2);
  const grouped = new Map(kinds.map(kind => [kind, []]));
  let unlinkedPopulation = 0;
  for (const { kind, cell } of rows) {
    grouped.get(kind).push([cell.ring]);
    if (kind === 'unlinked') unlinkedPopulation += cell.population ?? 0;
  }
  legend.replaceChildren(textNode('strong', title));
  for (const [kind, polygons] of grouped) {
    const { label, ...style } = GRID_ACCESS_STYLES[kind];
    if (polygons.length) L.polygon(polygons, {
      renderer: analysisRenderer, weight: 1, interactive: false, ...style,
    }).addTo(analysisLayer);
    if (kind === 'shared' && polygons.length) {
      L.polyline(polygons.flatMap(([ring]) => overlapStripes(ring)), {
        renderer: analysisRenderer, color: style.color, weight: 1.15, opacity: .9, interactive: false,
      }).addTo(analysisLayer);
    }
    const item = document.createElement('div');
    const swatch = textNode('i', '', 'analysis-swatch analysis-swatch--' + kind);
    swatch.style.backgroundColor = style.fillColor;
    swatch.style.border = (style.weight || 1) + 'px ' + (style.dashArray ? 'dashed ' : 'solid ') + style.color;
    swatch.setAttribute('aria-hidden', 'true');
    const legendLabel = kind === 'unlinked' ? label + ' · ' + people(unlinkedPopulation) : label;
    item.append(swatch, textNode('span', legendLabel));
    legend.append(item);
  }
}

function gridTime(seconds) {
  return Number.isFinite(seconds) ? exactTime(Math.ceil(seconds)) : '경로 없음';
}

function gridAt(point, accepts) {
  return getGridCells().find(({ bounds, ring, grid_id }) => {
    if (!accepts(grid_id) || !bounds.contains(point)) return false;
    // The SGIS rings are convex in the grid's map coordinates.
    let side = 0;
    return ring.every((a, i) => {
      const b = ring[(i + 1) % ring.length];
      const direction = Math.sign((b.lng - a.lng) * (point.lat - a.lat) - (b.lat - a.lat) * (point.lng - a.lng));
      side ||= direction;
      return !direction || direction === side;
    });
  });
}

function inspectGrid(event) {
  const showPopulation = byId('gridMap').getAttribute('aria-pressed') === 'true';
  if ((!showPopulation && !analysisByGrid.size) || map.dragging.moving()
      || event.target.closest('.leaflet-control, .leaflet-marker-icon, .leaflet-popup')) {
    gridTooltip.remove();
    return;
  }
  const point = map.mouseEventToLatLng(event);
  if (pointerWalkLink(point)) {
    gridTooltip.remove();
    return;
  }
  const cell = gridAt(point, id => showPopulation || analysisByGrid.has(id));
  if (!cell) {
    gridTooltip.remove();
    return;
  }
  const { population, grid_id, boundary_overlap } = cell;
  if (gridTooltip.getContent()?.dataset?.gridId !== grid_id) {
    const info = textNode('div', '', 'selected-pin-info');
    const analysis = analysisByGrid.get(grid_id);
    info.dataset.gridId = grid_id;
    info.append(textNode('strong', population === null ? '인구값 없음' : people(population)));
    if (analysis?.times) {
      info.append(textNode('span', '기존 · ' + gridTime(analysis.before)));
      for (const [slot, time] of analysis.times) {
        info.append(textNode('span', scenarioStyles[slot].label + ' 추가 후 · ' + gridTime(time)));
      }
    } else if (analysis) {
      const label = GRID_ACCESS_STYLES[analysis.kind].label;
      info.append(textNode('span', Number.isFinite(analysis.seconds)
        ? label + ' · ' + gridTime(analysis.seconds) : label));
    }
    info.append(textNode('span', grid_id + (boundary_overlap ? ' · 구 경계 겹침' : '')));
    gridTooltip.setContent(info);
  }
  gridTooltip.setLatLng(point).addTo(map);
}

function installPopulationSwitch() {
  const gridButton = byId('gridMap');
  const legend = byId('populationLegend');
  if (!populationData) {
    gridButton.disabled = true;
    gridButton.title = '격자 인구 데이터 파일이 필요해요.';
    return () => {};
  }

  for (const { color, label, opacity } of POPULATION_BANDS) {
    const item = document.createElement('li');
    const swatch = textNode('i', '');
    swatch.style.backgroundColor = color;
    swatch.style.opacity = Math.max(.35, opacity);
    swatch.setAttribute('aria-hidden', 'true');
    item.append(swatch, document.createTextNode(label));
    byId('populationScale').append(item);
  }

  let layer;
  function setGridVisible(visible) {
    if (visible === Boolean(layer && map.hasLayer(layer))) return;
    if (visible && !layer) {
      const renderer = canvasInPane('populationGrid', 350, .2);
      layer = L.geoJSON(populationData, {
        style({ properties: { population } }) {
          const band = POPULATION_BANDS.find(item => population !== null && population >= item.min)
            || POPULATION_BANDS.at(-1);
          return { renderer, color: '#514e71', opacity: .34, weight: .75, interactive: false,
            fillColor: band.color, fillOpacity: band.opacity };
        },
      });
    }
    if (visible) layer.addTo(map);
    else layer.remove();
    gridTooltip.remove();
    gridButton.setAttribute('aria-pressed', String(visible));
    legend.hidden = !visible;
    syncBaseMap();
    syncGridCredits();
  }
  gridButton.addEventListener('click', () => setGridVisible(gridButton.getAttribute('aria-pressed') !== 'true'));
  return setGridVisible;
}

function installWalkSwitch() {
  const button = byId('walkMap');
  const legend = byId('walkVolumeLegend');
  const container = map.getContainer();
  if (!walkVolume) {
    button.disabled = true;
    button.title = '보행 통행량 데이터 파일이 필요해요.';
    return () => {};
  }
  byId('walkVolumePeriod').textContent = walkPeriod();
  for (const { color, label, weight, dash } of WALK_BANDS) {
    const item = textNode('li', '');
    const swatch = textNode('canvas', '');
    const width = 42, height = 10;
    const scale = window.devicePixelRatio || 1;
    swatch.width = Math.round(width * scale);
    swatch.height = Math.round(height * scale);
    swatch.style.width = width + 'px';
    swatch.style.height = height + 'px';
    swatch.setAttribute('aria-hidden', 'true');
    const pen = swatch.getContext('2d');
    pen.scale(swatch.width / width, swatch.height / height);
    pen.strokeStyle = color;
    pen.globalAlpha = WALK_OPACITY;
    pen.lineWidth = weight;
    pen.lineCap = 'round';
    pen.setLineDash(dash);
    pen.beginPath();
    pen.moveTo(3, height / 2);
    pen.lineTo(width - 3, height / 2);
    pen.stroke();
    item.append(swatch, document.createTextNode(label));
    byId('walkVolumeScale').append(item);
  }

  let layer;
  const tooltip = L.tooltip({ direction: 'bottom', offset: [0, 12], className: 'selected-map-tooltip' });
  function inspectLink(event) {
    if (map.dragging.moving() || event.target.closest('.leaflet-control, .leaflet-marker-icon, .leaflet-popup')) {
      tooltip.remove();
      return;
    }
    const point = map.mouseEventToLatLng(event);
    const link = pointerWalkLink(point);
    if (!link) {
      tooltip.remove();
      return;
    }
    if (tooltip.getContent()?.dataset?.linkId !== link.id) {
      const info = textNode('div', '', 'selected-pin-info');
      info.dataset.linkId = link.id;
      info.append(textNode('strong', walkName(link)));
      info.append(textNode('span', link.trips.toLocaleString('ko-KR') + '건 · 도보 추정'));
      info.append(textNode('span', walkPeriod()));
      tooltip.setContent(info);
    }
    tooltip.setLatLng(point).addTo(map);
  }

  function setWalkVisible(visible) {
    if (visible === Boolean(layer && map.hasLayer(layer))) return;
    if (visible && !layer) {
      const renderer = canvasInPane('walkVolume', 425, .2);
      const byBand = WALK_BANDS.map(() => []);
      for (const link of walkVolume.links) {
        const band = WALK_BANDS.findIndex(item => link.trips >= item.min);
        byBand[band].push(...link.lines.map(line => L.GeoJSON.coordsToLatLngs(line)));
      }
      layer = L.layerGroup(WALK_BANDS.map(({ color, weight, dash }, i) => L.polyline(byBand[i], {
        renderer, interactive: false, color, weight, opacity: WALK_OPACITY,
        dashArray: dash.length ? dash.join(' ') : null,
      })).reverse());
    }
    if (visible) {
      layer.addTo(map);
      map.attributionControl.addAttribution(WALK_CREDITS);
      container.addEventListener('mousemove', inspectLink);
      container.addEventListener('click', inspectLink);
    } else {
      layer.remove();
      tooltip.remove();
      map.attributionControl.removeAttribution(WALK_CREDITS);
      container.removeEventListener('mousemove', inspectLink);
      container.removeEventListener('click', inspectLink);
    }
    button.setAttribute('aria-pressed', String(visible));
    legend.hidden = !visible;
    syncBaseMap();
  }
  button.addEventListener('click', () => setWalkVisible(button.getAttribute('aria-pressed') !== 'true'));
  container.addEventListener('mouseleave', () => tooltip.remove());
  map.on('movestart', () => tooltip.remove());
  return setWalkVisible;
}

function categoryDot(group) {
  const dot = textNode('span', '', 'category-dot');
  dot.style.backgroundColor = COLORS[group];
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

const filters = byId('filters');
const facilityFilters = Array.from(filters.querySelectorAll('button[data-group]'), button => {
  const group = button.dataset.group;
  const label = button.textContent.trim();
  const name = textNode('span', label, 'filter-name');
  const count = group === 'all' ? null : textNode('span', '', 'filter-count');
  if (count) button.replaceChildren(categoryDot(group), name, count);
  else button.replaceChildren(name);
  return { button, group, label, count };
});

function addLabels() {
  labels.clearLayers();
  if (basemapReady || map.getZoom() < 13) return;
  const seen = new Set();
  const visibleLabels = state.transport === 'bicycle' ? [...data.labels, ...data.bicycle.labels] : data.labels;
  for (const [name, lat, lon] of visibleLabels) {
    if (seen.has(name) || !map.getBounds().contains([lat, lon])) continue;
    seen.add(name);
    L.tooltip({ permanent: true, direction: 'center', className: 'map-label', opacity: .92, interactive: false })
      .setLatLng([lat, lon]).setContent(textNode('span', name)).addTo(labels);
  }
}
map.on('moveend', addLabels);

function styleBasemap(gl) {
  for (const layer of gl.getStyle().layers) {
    const label = layer.layout?.['text-field'];
    if (layer.type !== 'symbol' || label?.[1]?.[1] !== 'name:nonlatin') continue;
    gl.setLayoutProperty(layer.id, 'text-field', [
      'coalesce', ['get', 'name:ko'], ['get', 'name:nonlatin'], ['get', 'name'], label,
    ]);
  }
  if (gl.getLayer('building')) {
    gl.setPaintProperty('building', 'fill-color', '#dddeda');
    gl.setPaintProperty('building', 'fill-outline-color', '#cbcec9');
  }
  if (gl.getLayer('park')) gl.setPaintProperty('park', 'fill-color', '#dce8d8');
}

function installBasemap() {
  // The OpenFreeMap style, vector tiles, and labels require an internet connection.
  const note = byId('basemapStatus');
  if (typeof L.maplibreGL !== 'function' || !window.maplibregl) {
    note.hidden = false;
    return;
  }
  const layer = L.maplibreGL({
    pane: 'tilePane', style: BASEMAP_STYLE, interactive: false,
    attributionControl: { customAttribution: BASEMAP_CREDITS },
    localIdeographFontFamily: 'Apple SD Gothic Neo, Malgun Gothic, Noto Sans CJK KR, sans-serif',
  });
  function showSavedRoads() {
    basemapReady = false;
    fallback.addTo(map);
    addLabels();
    note.hidden = false;
  }
  try {
    layer.addTo(map);
  } catch {
    // The adapter may register Leaflet handlers before WebGL initialization fails.
    map.off(layer.getEvents(), layer);
    try {
      layer.remove();
    } catch {
      // The adapter has already detached its container if MapLibre was never created.
    }
    showSavedRoads();
    return;
  }
  const gl = layer.getMaplibreMap();
  const timeout = setTimeout(() => {
    layer.remove();
    showSavedRoads();
  }, 15000);
  gl.once('style.load', () => styleBasemap(gl));
  gl.once('webglcontextlost', () => {
    clearTimeout(timeout);
    layer.remove();
    showSavedRoads();
  });
  gl.on('idle', () => {
    if (basemapReady || !gl.queryRenderedFeatures().some(feature => feature.source === 'openmaptiles')) return;
    clearTimeout(timeout);
    basemapReady = true;
    fallback.remove();
    addLabels();
  });
}

function wholeDistrict() {
  map.fitBounds(district.getBounds().pad(.09), { maxZoom: 15, animate: false });
}

const facilities = [...data.facilities, ...data.bicycle.facilities];
const subwayEntrances = (window.GWANAK_SUBWAY?.entrances ?? []).map(([station, exit, point]) => ({
  name: station + ' ' + exit + '번 출구', station, point, address: '', caption: '지하철 출입구',
}));
const searchPlaces = [...subwayEntrances];
for (const facility of facilities) {
  const { name, point, address } = facility;
  const caption = facilityServiceLabel(facility);
  searchPlaces.push({ name, point, address, caption, facility, aliases: facility.aliases });
  for (const entrance of facility.accessRecords || []) {
    if (entrance.role !== 'separate') continue;
    searchPlaces.push({ name: name + ' ' + entrance.name, point: entrance.point, address, caption,
      facility, entrance, aliases: facility.aliases?.map(alias => alias + ' ' + entrance.name) });
  }
}
const distinctAddresses = new Set();
for (const [name, lat, lon] of [...data.addresses, ...data.bicycle.addresses]) {
  if (distinctAddresses.has(name)) continue;
  distinctAddresses.add(name);
  searchPlaces.push({ name, point: [lat, lon], address: '', caption: '지도 위치' });
}
for (const entry of window.GWANAK_SEARCH_PLACES ?? []) {
  const aliases = new Set(entry.aliases);
  if (entry.kind === '아파트 단지' || entry.kind === '공동주택') {
    for (const name of [entry.name, ...aliases]) {
      if (/아파트$/.test(name)) aliases.add(name.replace(/\s*아파트$/, ''));
      else if (entry.kind === '아파트 단지') aliases.add(name + '아파트');
    }
  }
  if (entry.address) aliases.add('서울특별시 관악구 ' + entry.address);
  const caption = [entry.kind, entry.address].filter(Boolean).join(' · ');
  searchPlaces.push({ ...entry, aliases: [...aliases], caption, searchPlace: true });
}
if (!subwayEntrances.some(place => place.name === '신림역 4번 출구')) {
  searchPlaces.unshift({ name: '신림역 4번 출구', point: data.start, address: '', caption: '지하철 출입구' });
}

function normalize(value) {
  return String(value || '').normalize('NFC').toLowerCase().replace(/[\s·.,()-]/g, '');
}
for (const entry of searchPlaces) {
  entry.nameKey = normalize(entry.name);
  entry.addressKey = normalize(entry.address);
  entry.aliasKeys = (entry.aliases || []).map(normalize);
}

const state = {
  mode: 'reach', transport: 'foot', speeds: { foot: 1.4, bicycle: 11.35 }, group: 'all',
  avoidStairs: false, coverageType: '도서관', coverageGroup: null, coverageGrid: null, coverageLocation: null,
  reach: null, found: [],
};
const scenario = {
  origin: null, one: null, two: null, type: DEFAULT_SCENARIO_TYPE, target: 'one', effect: 'both',
};

function activeRouting(transport = state.transport) {
  const profile = profiles[transport];
  const bicycle = transport === 'bicycle';
  const bounds = bicycle ? bicycleBounds : walkingBounds;
  const model = state.avoidStairs ? (profile.withoutStairs ??= {}) : profile;
  const network = model.network ??= routing.makeNetwork(profile.data.nodes, profile.data.edges, {
    avoidStairs: state.avoidStairs, grades: bicycle ? undefined : walkGrades,
  });
  const access = model.access ??= new Map((bicycle ? facilities : data.facilities).map(facility => [
    facility, facility.entrances.map(point => routing.snap(network, point, GATE_SNAP_M)).filter(Boolean),
  ]));
  const speed = bicycle ? state.speeds.bicycle / 3.6 : state.speeds.foot;
  const walkingApproaches = state.avoidStairs ? stairFreeGridApproaches : walkGridApproaches;
  const residentialApproaches = bicycle ? bicycleGridApproaches : walkingApproaches;
  return { transport, profile, network, access, bounds, speed, residentialApproaches,
    walkingSpeed: bicycle ? Math.min(state.speeds.foot, speed) : speed };
}
function howLong(seconds) {
  return seconds < 60 ? '1분 미만' : Math.round(seconds / 60) + '분';
}

function exactTime(seconds) {
  const total = Math.round(seconds);
  return Math.floor(total / 60) + '분 ' + total % 60 + '초';
}

function message(text) {
  status.textContent = text;
  status.hidden = !text;
}

function endMarker(place, kind = 'origin', label = '출발') {
  const icon = textNode('span', '', 'selected-pin');
  icon.append(textNode('span', '', 'selected-pin-dot'),
              textNode('span', label, 'selected-pin-label'));
  icon.setAttribute('aria-hidden', 'true');
  const info = textNode('div', '', 'selected-pin-info');
  if (place.fromMap) {
    const [latitude, longitude] = place.point;
    info.append(textNode('span', '위도 ' + latitude.toFixed(5)),
                textNode('span', '경도 ' + longitude.toFixed(5)));
  } else {
    info.append(textNode('strong', place.name));
    if (place.address && place.address !== place.name) info.append(textNode('span', place.address));
  }
  const marker = L.marker(place.point, {
    icon: L.divIcon({
      className: 'selected-map-marker selected-map-marker--' + kind,
      html: icon, iconSize: [34, 34], iconAnchor: [17, 17], tooltipAnchor: [0, -20],
    }),
    zIndexOffset: 2000, bubblingMouseEvents: false,
  }).addTo(endpoints);
  marker.getElement().setAttribute('aria-label', label + ' · ' + place.name);
  marker.bindTooltip(info, { direction: 'top', offset: [0, -5], className: 'selected-map-tooltip' });
  marker.on('click', () => marker.openTooltip());
  return marker;
}

function timeTo(network, search, entrances) {
  let best = null;
  for (const access of entrances) {
    const { seconds } = routing.arrive(network, search, access);
    if (Number.isFinite(seconds) && (!best || seconds < best.seconds)) {
      best = { seconds, access };
    }
  }
  return best;
}

function searchedPlaceOrigin(network, place, transport) {
  const mode = transport === 'bicycle' ? 'bicycle' : state.avoidStairs ? 'stairs' : 'foot';
  const entries = place.entrances?.[mode] ?? [];
  const housing = place.kind === '아파트 단지' || place.kind === '공동주택';
  const points = !entries.length && !housing && place.osm?.startsWith('node/') ? [place.point] : entries;
  let nearest = null;
  let nearestDistance = Infinity;
  for (const point of points) {
    const snap = routing.snap(network, point, 1);
    if (!snap) continue;
    const distance = routing.meters(point, place.point);
    if (distance < nearestDistance) {
      nearest = snap;
      nearestDistance = distance;
    }
  }
  return nearest;
}

function startFor(network, access, place, transport = state.transport) {
  if (place.searchPlace) return searchedPlaceOrigin(network, place, transport);
  if (place.entrance || place.station) return routing.snap(network, place.point, GATE_SNAP_M);
  if (place.facility?.accessRecords) return access.get(place.facility)?.[0];
  return routing.snap(network, place.point, ORIGIN_SNAP_M);
}

function entranceLabel(facility, access) {
  if (!access) return '';
  return facility.accessRecords?.find(record => record.role !== 'reference'
    && record.point[0] === access.point[0] && record.point[1] === access.point[1])?.name || '';
}

function appendFacilityDetails(container, facility, access) {
  const label = entranceLabel(facility, access);
  if (label) container.append(textNode('span', '도착 지점 · ' + label));
  container.append(textNode('span', facility.detail));
  const attribution = textNode(facility.sourceUrl ? 'a' : 'span', facility.source);
  if (facility.sourceUrl) {
    attribution.href = facility.sourceUrl;
    attribution.target = '_blank';
    attribution.rel = 'noopener';
  }
  container.append(attribution);
  if (!facility.accessRecords?.length) return;
  const details = textNode('details', '', 'entrance-details');
  details.append(textNode('summary', '출입구 조사 기록'));
  const list = textNode('ul', '');
  for (const entrance of facility.accessRecords) {
    const item = textNode('li', entrance.name + ' · ' + entrance.status);
    list.append(item);
  }
  details.append(list);
  container.append(details);
}

function pinRadius() {
  return map.getZoom() >= 16 ? 5 : map.getZoom() >= 15 ? 4 : 3;
}

function pinFor(entry) {
  const f = entry.facility;
  const marker = L.circleMarker(f.point, {
    renderer: pinRenderer, radius: pinRadius(), color: '#fff', weight: 1,
    fillColor: COLORS[f.group], fillOpacity: .96,
    bubblingMouseEvents: false,
  }).addTo(pins);
  marker.bindTooltip(textNode('span', f.name + ' · ' + howLong(entry.seconds)), { direction: 'top', offset: [0, -4] });
  const content = textNode('div', '', 'place-detail');
  content.append(textNode('strong', f.name),
                 textNode('span', f.type + ' · ' + profiles[state.transport].name + ' ' + howLong(entry.seconds)));
  if (f.address) content.append(textNode('span', f.address));
  appendFacilityDetails(content, f, entry.access);
  marker.bindPopup(content);
  return marker;
}

function showFacilities() {
  const list = byId('facilityList');
  list.replaceChildren();
  pins.clearLayers();
  const counts = new Map();
  for (const { facility } of state.found) {
    counts.set(facility.group, (counts.get(facility.group) || 0) + 1);
  }
  for (const { button, group, label, count } of facilityFilters) {
    if (!count) continue;
    const value = (counts.get(group) || 0).toLocaleString('ko-KR');
    count.textContent = value;
    button.setAttribute('aria-label', label + ', 15분 내 ' + value + '곳');
  }
  const matched = state.found.filter(r => state.group === 'all' || r.facility.group === state.group);
  byId('facilityCount').textContent = matched.length.toLocaleString('ko-KR') + '곳';
  if (!matched.length) {
    list.append(textNode('li', state.reach ? '이 조건으로 도달 가능한 수록 시설이 없어요.' : '출발 위치를 검색하거나 지도를 클릭해 보세요.', 'empty'));
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const entry of matched) {
    const f = entry.facility;
    const marker = pinFor(entry);
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    const name = textNode('span', '', 'facility-name');
    name.append(categoryDot(f.group), textNode('strong', f.name));
    button.append(name, textNode('small', facilityServiceLabel(f)),
                  textNode('span', howLong(entry.seconds), 'minutes'));
    button.addEventListener('click', () => {
      if (!map.getBounds().contains(f.point)) map.panTo(f.point);
      marker.openPopup();
    });
    li.append(button);
    fragment.append(li);
  }
  list.append(fragment);
}

let agentRouteVisible = false;

function clearMapOverlays() {
  if (agentRouteVisible) {
    agentRouteVisible = false;
    const pane = map.getPane('gridAnalysis');
    if (pane) pane.style.opacity = '';
    byId('mapLegend').hidden = state.mode !== 'reach';
  }
  paths.clearLayers();
  pins.clearLayers();
  endpoints.clearLayers();
  map.closePopup();
  message('');
}

function drawAgentRoute(start, end, route, origin, destination, summary) {
  cancelAnimationFrame(scheduled);
  clearMapOverlays();
  agentRouteVisible = true;
  gridTooltip.remove();
  const pane = map.getPane('gridAnalysis');
  if (pane) pane.style.opacity = '.28';
  byId('mapLegend').hidden = true;

  const approach = start.residentialApproach?.path;
  const departure = approach?.[0] ?? start.point;
  const road = route.path.slice(1, -1);
  const line = { renderer: overlay, color: '#1649a3', interactive: false, weight: 5 };
  L.polyline(approach ? approach.concat(road) : road, { ...line, color: '#fff', weight: 9 }).addTo(paths);
  L.polyline(approach ? approach.concat(road) : road, line).addTo(paths);
  for (const segment of [[start.point, start.coordinate], [end.coordinate, end.point]]) {
    if (routing.meters(...segment) > 1) {
      L.polyline(segment, { ...line, weight: 3, dashArray: '4 5' }).addTo(paths);
    }
  }

  endMarker({ ...origin, point: departure }, 'origin', '출발');
  endMarker({ ...destination, point: end.point }, 'route-destination', '도착');
  byId('currentStart').textContent = origin.name + ' → ' + destination.name;
  message(summary);
  return L.latLngBounds([...(approach || []), ...route.path]);
}

function edgeWarning(point, profile, speed) {
  const [w, s, e, n] = profile.data.bounds;
  const margin = Math.min(...[[point[0], w], [s, point[1]],
                              [point[0], e], [n, point[1]]].map(edge => routing.meters(point, edge)));
  if (margin < speed * MAX_TIME) message('도로 자료 경계에 가까워 일부 도달 구간이 잘릴 수 있어요.');
}

function renderReach() {
  clearMapOverlays();
  state.found = [];
  if (!state.reach) {
    byId('currentStart').textContent = '출발지 선택';
    message('출발 위치를 검색하거나 지도를 클릭해 주세요.');
    showFacilities();
    return;
  }
  byId('currentStart').textContent = state.reach.name;
  const marker = endMarker(state.reach);
  const { profile, network, access, bounds, speed, walkingSpeed } = activeRouting();
  const start = startFor(network, access, state.reach);
  if (state.reach.facility) {
    const content = textNode('div', '', 'place-detail');
    content.append(textNode('strong', state.reach.name));
    appendFacilityDetails(content, state.reach.facility);
    marker.bindPopup(content);
  }
  if (state.reach.facility?.entrances.length === 0) {
    message(state.reach.facility.detail);
    showFacilities();
    return;
  }
  if (!start || !bounds.contains(state.reach.point)) {
    message(state.reach.searchPlace
      ? '지도에서 장소를 찾았어요. 이 이동 조건의 진입로가 확인되지 않아, 실제 출입구를 지도에서 찍으면 계산할 수 있어요.'
      : state.avoidStairs && bounds.contains(state.reach.point)
      ? '이 위치에서 계단을 피할 수 있는 연결로를 찾지 못했어요. 다른 출발점을 선택해 주세요.'
      : '이 위치에서 ' + profile.name + '로 연결할 길을 찾지 못했어요. 지도에 보이는 길 가까이를 눌러 주세요.');
    showFacilities();
    return;
  }
  marker.setLatLng(start.point);
  if (state.reach.searchPlace && state.reach.entrances) {
    marker.bindTooltip(textNode('div', state.reach.name + ' · 지도에 기록된 단지 진입로 기준'),
      { direction: 'top', offset: [0, -5], className: 'selected-map-tooltip' });
  }
  const search = routing.explore(network, start, speed, MAX_TIME, walkingSpeed);
  for (const [time, color, weight] of [[900, '#b07b38', 3.7], [600, '#2e8eaf', 4.0], [300, '#087e70', 4.6]]) {
    L.polyline(routing.reachable(network, search, time), {
      renderer: overlay, color, weight, opacity: .9, interactive: false,
    }).addTo(paths);
  }
  for (const [facility, entrances] of access) {
    const found = timeTo(network, search, entrances);
    if (found && found.seconds <= MAX_TIME) state.found.push({ ...found, facility });
  }
  state.found.sort((a, b) => a.seconds - b.seconds);
  showFacilities();
  edgeWarning(state.reach.point, profile, speed / network.minTimeFactor);
}

function facilitiesOfType(access, type) {
  const { group, facilityTypes } = SCENARIO_FACILITY_TYPES.get(type);
  return Array.from(access).filter(([facility]) => facility.group === group && facilityTypes.includes(facility.type));
}

function nearestScenarioFacility(network, search, existing) {
  let nearest = null;
  for (const [facility, entrances] of existing) {
    const arrival = timeTo(network, search, entrances);
    if (arrival && (!nearest || arrival.seconds < nearest.seconds)) nearest = { ...arrival, facility };
  }
  return nearest;
}

let gridAccess;
let coverageModel;
let coverageOutline;

function gridBaseline(model, type, entrances) {
  gridAccess ??= window.GridAccess.create(routing, getGridCells(), MAX_TIME, ORIGIN_SNAP_M);
  return gridAccess.measure(model, type, entrances);
}

function appendRadarElement(svg, tag, attributes) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  svg.append(element);
}

function renderRadar(axes) {
  const svg = byId('coverageRadar');
  const options = byId('coverageRadarOptions');
  svg.replaceChildren();
  const summaries = [];
  const cx = 165, cy = 123, radius = 74;
  const point = (i, scale) => {
    const angle = i * Math.PI * 2 / axes.length - Math.PI / 2;
    return [cx + Math.cos(angle) * radius * scale, cy + Math.sin(angle) * radius * scale];
  };
  for (const level of [1, 2 / 3, 1 / 3]) {
    const points = axes.map((_, i) => point(i, level).join(',')).join(' ');
    appendRadarElement(svg, 'polygon', { points, class: 'radar-ring' });
  }
  for (const [i, { id, label, value, reached, total }] of axes.entries()) {
    const [x, y] = point(i, 1);
    appendRadarElement(svg, 'line', { x1: cx, y1: cy, x2: x, y2: y, class: 'radar-axis' });
    let button = options.children[i];
    if (!button) {
      const [labelX, labelY] = point(i, i === 0 ? 1.34 : 1.49);
      button = textNode('button', '', 'radar-option');
      button.type = 'button';
      button.dataset.coverageGroup = id;
      button.style.setProperty('--axis-x', labelX / 330 * 100 + '%');
      button.style.setProperty('--axis-y', (labelY + 4) / 246 * 100 + '%');
      button.setAttribute('aria-controls', 'coverageServices');
      button.append(textNode('span', label, 'radar-label'), textNode('span', '', 'radar-score'));
      options.append(button);
    }
    const score = value === null ? '산출 불가' : reached + '/' + total + '종 · ' + Math.round(value * 100) + '%';
    button.lastElementChild.textContent = score;
    button.setAttribute('aria-label', label + ' ' + score);
    summaries.push(label + ' ' + score);
  }
  svg.setAttribute('aria-label', summaries.join(', '));
  const vertices = axes.map(({ value }, i) => value === null ? null : point(i, value));
  if (vertices.every(Boolean)) {
    appendRadarElement(svg, 'polygon', { points: vertices.map(p => p.join(',')).join(' '), class: 'radar-result' });
  }
  for (const vertex of vertices) {
    if (vertex) appendRadarElement(svg, 'circle', { cx: vertex[0], cy: vertex[1], r: 4, class: 'radar-point' });
  }
}

function diagnosisDistance(meters) {
  return meters >= 1000 ? (meters / 1000).toLocaleString('ko-KR', { maximumFractionDigits: 1 }) + 'km'
    : Math.round(meters).toLocaleString('ko-KR') + 'm';
}

function openDiagnosisScenario(cell, label) {
  clearRecommendation();
  clearSuggestedCandidates();
  scenario.type = byId('scenarioType').value = scenarioTypeFor(label);
  scenario.origin = { name: '거주 격자 ' + cell.grid_id, point: cell.point, gridId: cell.grid_id };
  setPlaceInput('scenarioOrigin', scenario.origin);
  scenario.effect = 'both';
  setScenarioTarget('one');
  setMode('scenario');
  byId('scenarioOrigin').scrollIntoView({ block: 'nearest' });
}

function diagnosisAction(cell, label, text = label + ' 후보 보기') {
  const button = textNode('button', text, 'coverage-diagnosis-action');
  button.type = 'button';
  button.addEventListener('click', () => openDiagnosisScenario(cell, label));
  return button;
}

function renderGridDiagnosis(cell, accessNote) {
  const list = byId('coverageDiagnosisItems');
  const note = byId('coverageDiagnosisNote');
  const compare = byId('coverageDiagnosisCompare');
  list.replaceChildren();
  compare.replaceChildren();
  if (accessNote) {
    note.textContent = accessNote;
    return;
  }
  const selection = COVERAGE_MAP_TYPES.get(state.coverageType);
  const { gaps, unresolved } = gridAccess.diagnose(coverageModel, cell.grid_id, COVERAGE_CATEGORIES, selection);
  note.textContent = gaps.length ? '수록 시설과 등록된 출입구를 기준으로 계산했어요.'
    : unresolved ? '일부 시설 유형은 도로망에 연결된 수록 출입구가 없어 도달 여부를 확인하기 어려워요.'
    : '대표 서비스와 지도에서 선택한 시설 유형에 모두 15분 안에 도달할 수 있어요.';
  if (!gaps.some(gap => gap.label === selection.label)) {
    compare.append(diagnosisAction(cell, selection.label));
  }
  for (const gap of gaps) {
    const item = textNode('li', '', 'coverage-diagnosis-item');
    item.append(textNode('h4', gap.label));
    if (gap.seconds === null) {
      item.append(textNode('p', '현재 이동 조건으로 수록 시설까지 연결되는 경로를 찾지 못했어요.'));
      item.append(diagnosisAction(cell, gap.label));
      list.append(item);
      continue;
    }
    const travel = coverageModel.profile.name;
    const time = travel + ' ' + gridTime(gap.seconds) + ' · 15분 기준보다 ' + gridTime(gap.seconds - MAX_TIME) + ' 초과';
    item.append(textNode('p', gap.facilityName + '까지 ' + time, 'coverage-diagnosis-time'));
    if (gap.slopeDelay) {
      const extra = Math.ceil(gap.seconds) - Math.ceil(gap.flatSeconds);
      const slopeNote = `같은 경로를 평지로 계산하면 ${gridTime(gap.flatSeconds)}예요. 경사를 반영하면 ${gridTime(extra)} 더 걸리는 것으로 추정돼요.`;
      item.append(textNode('p', `${slopeNote} ${WALK_ELEVATION_NOTE}`));
    }
    if (gap.detour) {
      item.append(textNode('p', '직선 ' + diagnosisDistance(gap.directDistance) + '에 비해 도로망 경로는 ' + diagnosisDistance(gap.distance) + '예요.'));
    }
    if (!gap.slopeDelay && !gap.detour) {
      item.append(textNode('p', '가장 빨리 닿는 수록 시설까지 ' + diagnosisDistance(gap.distance) + '를 이동해야 해요.'));
    }
    item.append(diagnosisAction(cell, gap.label));
    list.append(item);
  }
}

function renderCoverageServices(cell) {
  const selection = COVERAGE_MAP_TYPES.get(state.coverageType);
  const group = state.coverageGroup ?? selection.group;
  const category = COVERAGE_CATEGORIES.find(item => item.id === group);
  byId('coverageServiceTitle').textContent = category.label + ' 시설별 접근성';
  for (const button of byId('coverageRadarOptions').children) {
    button.setAttribute('aria-pressed', String(button.dataset.coverageGroup === group));
  }
  const details = byId('coverageServices');
  const active = details.contains(document.activeElement) ? document.activeElement.dataset.coverageType : undefined;
  details.replaceChildren();
  for (const type of COVERAGE_MAP_TYPES.values()) {
    if (type.group !== group) continue;
    const { kind, seconds } = gridAccess.coverage(coverageModel, type).rows.get(cell.grid_id);
    const status = kind === 'reached' ? '충족 · ' + gridTime(seconds) : GRID_ACCESS_STYLES[kind].label;
    const item = document.createElement('li');
    const button = textNode('button', '', 'coverage-service-option');
    button.type = 'button';
    button.dataset.coverageType = type.label;
    button.setAttribute('aria-pressed', String(type.label === state.coverageType));
    const time = textNode('span', status, 'coverage-service-status');
    if (kind === 'reached') time.classList.add('coverage-service-reached');
    button.append(textNode('strong', type.label), time);
    item.append(button);
    details.append(item);
    if (type.label === active) button.focus({ preventScroll: true });
  }
}

function renderCoverageProfile(emptyMessage) {
  if (coverageOutline) analysisLayer.removeLayer(coverageOutline);
  coverageOutline = null;
  const profile = byId('coverageProfile');
  const note = byId('coverageNote');
  const row = analysisByGrid.get(state.coverageGrid);
  const picker = byId('coverageGridChoice');
  picker.value = state.coverageGrid ?? '';
  if (picker.selectedIndex === -1) picker.value = '';
  profile.hidden = !row;
  note.hidden = Boolean(row);
  if (!row) {
    note.textContent = emptyMessage || '지도에서 색칠된 격자를 누르면 다섯 분야의 접근성을 확인할 수 있어요.';
    return;
  }

  const { cell, kind, residentialApproach } = row;
  coverageOutline = L.layerGroup([
    L.polygon(cell.ring, { renderer: analysisRenderer, color: '#123e73', weight: 4, fill: false, interactive: false }),
  ]).addTo(analysisLayer);
  const accessNote = byId('coverageResidentialApproach');
  accessNote.hidden = !residentialApproach;
  const roadview = byId('coverageApproachRoadview');
  roadview.hidden = !residentialApproach?.roadviewUrl;
  if (residentialApproach?.roadviewUrl) roadview.href = residentialApproach.roadviewUrl;
  if (residentialApproach) {
    byId('coverageApproachSeoul').hidden = !residentialApproach.seoulLinkIds?.length;
    const osm = byId('coverageApproachOsm');
    const osmWay = residentialApproach.osmWayIds?.[0];
    osm.hidden = !osmWay;
    if (osmWay) osm.href = 'https://www.openstreetmap.org/way/' + osmWay;
    byId('coverageApproachTiming').textContent = state.transport === 'bicycle'
      ? '구간은 자전거를 끌고 가는 시간으로 계산해요.'
      : '구간의 이동시간도 포함해요.';
    L.polyline(residentialApproach.path, {
      renderer: analysisRenderer, color: '#123e73', weight: 4, dashArray: '5 5', interactive: false,
    }).addTo(coverageOutline);
    byId('coverageApproachLength').textContent = Math.round(residentialApproach.distanceM).toLocaleString('ko-KR') + 'm';
  }
  byId('coveragePopulation').textContent = '격자 인구 ' + people(cell.population);
  byId('coverageGridId').textContent = cell.grid_id;
  byId('coverageSelectedType').textContent = state.coverageType;
  byId('coverageSelectedTime').textContent = Number.isFinite(row.seconds)
    ? gridTime(row.seconds) : GRID_ACCESS_STYLES[kind].label;
  const axes = COVERAGE_CATEGORIES.map(category => {
    const result = gridAccess.coverage(coverageModel, category);
    const { reached, kind } = result.rows.get(cell.grid_id);
    const total = result.services.length;
    const value = kind === 'unknown' || kind === 'unlinked' ? null : reached / total;
    return { id: category.id, label: category.label, reached, total, value };
  });
  renderRadar(axes);
  const explanation = byId('coverageExplanation');
  const unlinkedNote = kind !== 'unlinked' ? ''
    : state.transport === 'foot' && state.avoidStairs && !stairFreeGridApproaches[cell.grid_id] && walkGridApproaches[cell.grid_id]
      ? '계단 없이 도보망까지 닿는 경로를 확인하지 못했어요. 이 격자의 인구는 접근성 집계에서 제외해요.'
      : '이 격자에서 도로망까지 통행 가능한 연결 경로를 확인하지 못했어요. 이 격자의 인구는 접근성 집계에서 제외해요.';
  explanation.textContent = unlinkedNote ? ''
    : '점수는 분야별 대표 서비스 중 15분 안에 도달하는 종류의 비율이에요.';
  renderCoverageServices(cell);
  renderGridDiagnosis(cell, unlinkedNote);
}

function renderCoverage() {
  clearMapOverlays();
  coverageModel = activeRouting();
  const label = state.coverageType;
  const selection = COVERAGE_MAP_TYPES.get(label);
  byId('currentStart').textContent = label + ' · 15분 접근성';
  if (!populationData) {
    showGridAnalysis();
    renderCoverageProfile('격자 인구 데이터 파일을 불러오지 못했어요.');
    return;
  }
  gridAccess ??= window.GridAccess.create(routing, getGridCells(), MAX_TIME, ORIGIN_SNAP_M);
  const { rows } = gridAccess.coverage(coverageModel, selection);
  const kinds = ['reached', 'gap', 'unknown', 'unlinked'];
  const visibleKinds = new Set(Array.from(rows.values(), row => row.kind));
  showGridAnalysis(label + ' 15분 접근성', [...rows.values()], kinds.filter(kind => visibleKinds.has(kind)));
  const related = state.coverageLocation?.cells ?? [];
  if (related.length) {
    L.polygon(related.map(cell => [cell.ring]), {
      renderer: analysisRenderer, color: '#7442a6', weight: 2.5, dashArray: '4 3',
      fill: false, interactive: false,
    }).addTo(analysisLayer);
  }
  renderCoverageProfile(rows.size ? undefined : '거주 인구가 확인된 격자가 없어요.');
}

function updateCoverageSearchResult() {
  const location = state.coverageLocation;
  const result = byId('coverageSearchResult');
  result.hidden = !location;
  if (!location) return;
  const { place, cells, hasFootprint } = location;
  byId('coverageLocationNote').textContent = cells.length
    ? (hasFootprint ? '겹치는 거주 격자 ' + cells.length.toLocaleString('ko-KR') + '개'
      + (cells.length > 1 ? ' · 보라색 점선' : '') : '대표 위치가 속한 거주 격자 1개')
    : (hasFootprint ? '이 장소와 겹치는 거주 격자를 확인하지 못했어요.'
      : '이 장소의 대표 위치에서 거주 격자를 확인하지 못했어요.');
  byId('coverageGridPicker').hidden = cells.length <= 1;
  const picker = byId('coverageGridChoice');
  picker.replaceChildren(new Option('지도에서 다른 격자를 선택했어요', '', false, false));
  picker.options[0].hidden = true;
  for (const [index, cell] of cells.entries()) {
    picker.add(new Option((index === 0 ? '대표 격자 · ' : '') + cell.grid_id + ' · ' + people(cell.population), cell.grid_id));
  }
}

function focusCoverageLocation() {
  const { place, cells } = state.coverageLocation;
  if (!cells.length) {
    map.setView(place.point, Math.max(map.getZoom(), 16), { animate: false });
    return;
  }
  const bounds = L.latLngBounds(cells.flatMap(cell => [cell.bounds.getSouthWest(), cell.bounds.getNorthEast()]));
  map.fitBounds(bounds.pad(.18), { animate: false, maxZoom: 17 });
}

function coverageCellsFor(place) {
  let cells;
  const osm = place.osm ?? place.facility?.id?.match(/^osm-(way|relation)-(\d+)$/)?.slice(1).join('/');
  const ids = !place.entrance && window.GWANAK_PLACE_GRIDS?.[osm];
  if (ids) {
    const byId = new Map(getGridCells().filter(cell => cell.population > 0).map(cell => [cell.grid_id, cell]));
    cells = ids.map(id => byId.get(id)).filter(Boolean);
  } else {
    const cell = gridAt(L.latLng(place.point), () => true);
    cells = cell?.population > 0 ? [cell] : [];
  }
  return { cells, hasFootprint: Boolean(ids) };
}

function selectCoverageLocation(place) {
  const { cells, hasFootprint } = coverageCellsFor(place);
  setPlaceInput('coverageSearch', place);
  byId('coverageSearchError').hidden = true;
  state.coverageLocation = { place, cells, hasFootprint };
  state.coverageGrid = cells[0]?.grid_id ?? null;
  updateCoverageSearchResult();
  setMode('coverage');
  focusCoverageLocation();
}

function selectCoverageGrid(point) {
  if (!analysisByGrid.size) return;
  const cell = gridAt(point, id => analysisByGrid.has(id));
  state.coverageGrid = cell?.grid_id ?? null;
  if (agentRouteVisible) renderCoverage();
  else renderCoverageProfile('거주 인구가 확인된 격자를 선택해 주세요.');
  if (cell && window.matchMedia('(max-width: 730px)').matches) {
    byId('coveragePanel').scrollIntoView({ block: 'start' });
  }
}

function renderPopulationImpact(model, existing, candidates) {
  const benefits = new Map();
  const effects = new Map();
  const results = byId('populationImpact');
  const note = byId('populationImpactNote');
  results.replaceChildren();
  byId('impactTitle').textContent = '관악구 ' + model.profile.name + ' 15분 도달 인구';
  if (!populationData) {
    note.textContent = '격자 인구 데이터 파일을 불러오지 못했어요.';
    return { benefits, effects };
  }

  const baseline = gridBaseline(model, scenario.type, existing.flatMap(([, entrances]) => entrances));
  const disconnected = baseline.totals.unlinked.population;
  function addResult(label, value, increase) {
    const detail = document.createElement('dd');
    detail.append(value === undefined
      ? textNode('span', '도로망 연결 불가', 'population-unavailable')
      : populationFigure(value));
    if (increase !== undefined) {
      const added = textNode('span', '신규 ', 'population-increase');
      added.append(populationFigure(increase, '+'));
      detail.append(added);
    }
    results.append(textNode('dt', label), detail);
  }
  addResult('현재', baseline.totals.reached.population);
  for (const [slot, entrance] of candidates) {
    const { label } = scenarioStyles[slot];
    if (!entrance) {
      addResult(label + ' 추가');
      continue;
    }
    const { benefit, highlighted } = gridAccess.addFacility(baseline, entrance);
    benefits.set(slot, benefit);
    effects.set(slot, highlighted);
    addResult(label + ' 추가', benefit.after, benefit.newlyCovered);
  }
  note.textContent = '후보를 한 곳씩 추가한 결과예요. 2024년 100m 거주 격자의 대표 출발점에서 수록 시설 출입구까지의 시간을 추정했어요. 값이 없는 격자'
    + (disconnected ? '와 도로망 연결을 확인하지 못한 주민 ' + people(disconnected) + '을' : '를')
    + ' 집계에서 제외했어요.';
  return { benefits, effects };
}

let scenarioEffects = new Map();
const effectButtons = document.querySelectorAll('[data-scenario-effect]');

function renderScenarioEffects(fit = false) {
  for (const button of effectButtons) {
    const slot = button.dataset.scenarioEffect;
    button.disabled = slot === 'both' ? !scenarioEffects.size : !scenarioEffects.has(slot);
    button.setAttribute('aria-pressed', String(scenario.effect === slot));
  }
  byId('effectControls').hidden = !scenario.one || !scenario.two;
  const status = byId('effectStatus');
  const selected = [...scenarioEffects].filter(([slot]) => scenario.effect === 'both' || slot === scenario.effect);
  status.hidden = !selected.length;
  const combined = new Map();
  for (const [slot, rows] of selected) {
    for (const { cell, before, after } of rows) {
      const shared = combined.get(cell.grid_id);
      if (shared) {
        shared.kind = 'shared';
        shared.times.push([slot, after]);
      } else {
        combined.set(cell.grid_id, { cell, before, kind: slot, times: [[slot, after]] });
      }
    }
  }
  const rows = [...combined.values()];
  const kinds = selected.map(([slot]) => slot);
  const summary = selected.map(([slot, cells]) => scenarioStyles[slot].label + ' ' + cells.length.toLocaleString('ko-KR') + '개');
  if (selected.length > 1) {
    const sharedCount = rows.filter(({ kind }) => kind === 'shared').length;
    summary.push('공통 ' + sharedCount.toLocaleString('ko-KR') + '개');
    if (sharedCount) kinds.push('shared');
  }
  status.textContent = '새로 15분 이내 · ' + summary.join(' · ');
  showGridAnalysis('후보별 신규 도달 격자', rows, kinds);
  if (fit && rows.length) {
    const bounds = L.latLngBounds(selected.map(([slot]) => scenario[slot].point));
    for (const { cell } of rows) bounds.extend(cell.bounds);
    map.fitBounds(bounds.pad(.24), { animate: false, maxZoom: 16 });
  }
}

for (const button of effectButtons) {
  button.addEventListener('click', () => {
    const slot = button.dataset.scenarioEffect;
    scenario.effect = slot;
    renderScenarioEffects(true);
  });
}

let parcelState = 'unloaded';
let latestBenefits;
let parcelLoad;
let recommendationParcels;
let recommendationRun;
let recommendationReport;
let recommendationContext;

function loadParcels() {
  if (parcelLoad) return parcelLoad;
  parcelState = 'loading';
  parcelLoad = new Promise(resolve => {
    const script = document.createElement('script');
    script.src = 'parcel-data.js';
    function finish() {
      const parcels = window.GWANAK_PARCELS;
      const ready = Array.isArray(parcels);
      parcelState = ready ? 'ready' : 'unavailable';
      if (ready) candidateData.setParcels(parcels);
      if (state.mode === 'scenario' && latestBenefits) renderCandidateComparison(latestBenefits);
      resolve(ready ? parcels : null);
    }
    script.addEventListener('load', finish, { once: true });
    script.addEventListener('error', finish, { once: true });
    document.head.append(script);
  });
  return parcelLoad;
}

function recommendationKey() {
  return JSON.stringify([scenario.origin?.point, scenario.origin?.gridId, scenario.type, scenario.one?.point, scenario.two?.point,
    state.transport, state.speeds.foot, state.speeds.bicycle, state.avoidStairs]);
}

function showRecommendationStatus(text) {
  const status = byId('recommendationStatus');
  status.textContent = text;
  status.hidden = !text;
}

function clearRecommendation() {
  recommendationRun?.abort();
  recommendationRun = null;
  recommendationReport = null;
  recommendationContext = null;
  byId('recommendCandidates').disabled = false;
  showRecommendationStatus('');
}

function clearSuggestedCandidates() {
  const slots = ['one', 'two'].filter(slot => scenario[slot] && !scenario[slot].fromMap);
  for (const slot of slots) scenario[slot] = null;
  return slots.length > 0;
}

async function recommendCandidates() {
  clearRecommendation();
  if (clearSuggestedCandidates()) renderScenario();
  const place = matchInput('scenarioOrigin');
  if (!place) {
    showRecommendationStatus('지도에서 검토할 지역을 찍거나 시설명·주소를 검색해 주세요.');
    return;
  }
  if (place !== scenario.origin) selectPlace('scenarioOrigin', place, false);
  const model = activeRouting();
  const start = scenarioStart(model, place);
  if (!start) {
    showRecommendationStatus('검토할 지점을 현재 도로망에 연결할 수 없어요.');
    return;
  }
  if (!populationData || !recommendationData || !window.FacilityRecommendation) {
    showRecommendationStatus('후보 추천에 필요한 격자 또는 부지 자료를 불러오지 못했어요.');
    return;
  }
  const existing = facilitiesOfType(model.access, scenario.type).filter(([, entrances]) => entrances.length);
  if (!existing.length) {
    showRecommendationStatus('이 시설 유형은 도로망에 연결된 기존 시설 자료가 없어 추천을 계산할 수 없어요.');
    return;
  }
  recommendationContext = recommendationKey();
  const run = new AbortController();
  recommendationRun = run;
  byId('recommendCandidates').disabled = true;
  showRecommendationStatus('검토 지역의 사각지대와 후보 필지를 비교하는 중이에요.');
  try {
    const parcels = await loadParcels();
    run.signal.throwIfAborted();
    if (!parcels) {
      showRecommendationStatus('필지 자료를 불러오지 못했어요.');
      return;
    }
    recommendationParcels ??= new Map(parcels.map(parcel => [parcel.pnu, parcel]));
    const type = scenario.type;
    const baseline = gridBaseline(model, type, existing.flatMap(([, entrances]) => entrances));
    const result = await window.FacilityRecommendation.recommend({
      routing, gridAccess, baseline, start, type, group: existing[0][0].group,
      ...recommendationData, parcels: recommendationParcels, nearbyWalk: candidateData.nearbyWalk,
      matchesParcel: ({ point, pnu }) => candidateData.compare(point).parcel.pnu === pnu,
      limit: MAX_TIME, gateDistance: GATE_SNAP_M, signal: run.signal,
    });
    run.signal.throwIfAborted();
    const { recommendations, regionalPopulation, reviewPopulation, minArea, checked, preferredSeparationM } = result;
    if (!recommendations.length) {
      const { label } = SCENARIO_FACILITY_TYPES.get(type);
      if (regionalPopulation > 0) {
        const gap = label + ' 15분 사각지대 인구 ' + people(regionalPopulation) + '. ';
        showRecommendationStatus(gap + (checked
          ? '도로망에 연결된 부지 ' + checked.toLocaleString('ko-KR')
            + '곳을 검토했지만 추천 조건을 모두 만족하는 부지를 찾지 못했어요.'
          : '면적·용도지역 등 부지 기준을 충족하고 도로망에 연결되는 후보를 찾지 못했어요.'));
      } else if (reviewPopulation > 0) {
        showRecommendationStatus('검토 지역에서 분석 가능한 주민 ' + people(reviewPopulation)
          + '이 모두 수록된 ' + label + ' 시설에 15분 안에 갈 수 있어요. 신규 15분 수혜 인구는 0명이에요.');
      } else {
        showRecommendationStatus('이 출발지의 15분 검토 지역에서 도로망에 연결된 거주 격자를 찾지 못했어요.');
      }
      return;
    }
    const [one, two] = recommendations;
    scenario.one = { name: one.name, point: one.point };
    scenario.two = two ? { name: two.name, point: two.point } : null;
    scenario.effect = 'both';
    recommendationReport = { one, two, regionalPopulation, minArea };
    recommendationContext = recommendationKey();
    setScenarioTarget('one');
    renderScenario(true);
    let pairStatus = ' 추천 조건을 충족하는 두 번째 부지를 찾지 못했어요.';
    if (two) {
      const separation = '약 ' + Math.round(two.separationM).toLocaleString('ko-KR') + 'm';
      const separationNote = ' 두 후보의 가상 출입구 사이 직선거리는 ' + separation + '예요.';
      let alternativeNote = two.separationM < preferredSeparationM ? ' 후보 2는 인근 대체 부지예요.' : '';
      if (two.exclusiveLocal === 0) {
        alternativeNote = ' 후보 2는 대체 부지예요. 검토 지역에서 후보 2의 신규 수혜 주민은 모두 후보 1의 신규 수혜에 포함돼요.';
      }
      pairStatus = alternativeNote + separationNote;
    }
    showRecommendationStatus('자동 추천 ' + recommendations.length + '곳 · 검토 지역 사각지대 인구 '
      + people(regionalPopulation) + ' · 대지 ' + minArea.toLocaleString('ko-KR') + '㎡ 이상 검토.' + pairStatus);
  } catch (error) {
    if (run.signal.aborted) return;
    console.error(error);
    showRecommendationStatus('후보를 계산하는 중 문제가 생겼어요. 후보 추천을 다시 눌러 주세요.');
  } finally {
    if (recommendationRun === run) {
      recommendationRun = null;
      byId('recommendCandidates').disabled = false;
    }
  }
}

function renderCandidateComparison(benefits) {
  latestBenefits = benefits;
  const panel = byId('candidateEvidence');
  const target = byId('candidateComparison');
  const slots = ['one', 'two'].filter(slot => scenario[slot]);
  panel.hidden = !slots.length;
  target.replaceChildren();
  scenario.comparison = slots.map(slot => ({
    slot, point: scenario[slot].point, population: benefits.get(slot) ?? null,
    recommendation: recommendationReport?.[slot] ?? null, ...candidateData.compare(scenario[slot].point),
  }));
  if (!slots.length) return;
  if (parcelState === 'unloaded') loadParcels();

  const number = value => value.toLocaleString('ko-KR');
  const table = textNode('table', '', 'candidate-table');
  table.setAttribute('aria-labelledby', 'candidateEvidenceTitle');
  const heading = table.createTHead().insertRow();
  function header(row, value, scope) {
    const node = textNode('th', value);
    node.scope = scope;
    row.append(node);
  }
  header(heading, '비교 항목', 'col');
  for (const slot of slots) header(heading, scenarioStyles[slot].label, 'col');
  const body = table.createTBody();
  const parcelMessages = {
    unavailable: parcelState === 'loading' ? '필지 자료 불러오는 중' : '필지 자료 불러오기 실패',
    unmatched: '수록 필지 없음',
    ambiguous: '여러 필지에 걸침',
  };
  function parcelValue(site, value) {
    return site.status === 'found' ? value(site) : parcelMessages[site.status];
  }
  const rows = [
    ['신규 15분 도달', ({ population }) => population ? populationFigure(population.newlyCovered, '+') : '산출 불가'],
    ['100m 내 통행 최다 구간', ({ walk }) => {
      if (!walk) return '통행량 자료 없음';
      if (!walk.strongest) return '집계된 구간 없음';
      const { strongest } = walk;
      return [
        number(strongest.trips) + '건',
        walkName(strongest) + ' · 약 ' + number(Math.round(strongest.distanceM)) + 'm',
      ];
    }],
    ['필지·지목', ({ parcel }) => parcelValue(parcel, site => [
      site.address + ' · ' + (site.landUse || '지목 미확인'),
      ['도로', '하천', '구거', '철도용지'].includes(site.landUse) ? '후보 위치 재검토' : '',
    ])],
    ['필지 도형 면적', ({ parcel }) => parcelValue(parcel, site => number(site.areaM2) + '㎡')],
    ['용도지역', ({ parcel }) => parcelValue(parcel, site => site.zones.join(', ') || '중첩 자료 없음')],
    ['도로 필지 접면', ({ parcel }) => parcelValue(parcel, site => {
      if (site.roadBoundaryM === null) return site.landUse === '도로' ? '도로 필지 자체' : '확인 불가';
      return site.roadBoundaryM > 0 ? '약 ' + number(site.roadBoundaryM) + 'm 인접' : '인접 경계 미확인';
    })],
    ['개발제한구역', ({ parcel }) => parcelValue(parcel, site => site.greenbelt ? '중첩 있음' : '중첩 없음')],
    ['건축물대장 주용도', ({ parcel }) => parcelValue(parcel, site =>
      recommendationData?.buildingUses[site.pnu]?.join(', ') || '추가 확인 필요')],
  ];
  if (recommendationReport) {
    const localRows = [
      ['검토 지역 신규 도달', ({ recommendation }) =>
        recommendation ? populationFigure(recommendation.local, '+') : '산출 불가'],
    ];
    if (recommendationReport.two) {
      localRows.push(['해당 후보에서만 신규 도달', ({ recommendation }) =>
        recommendation?.exclusiveLocal === undefined ? '산출 불가' : populationFigure(recommendation.exclusiveLocal)]);
    }
    rows.unshift(...localRows);
  }
  for (const [label, getValue] of rows) {
    const row = body.insertRow();
    header(row, label, 'row');
    for (const candidate of scenario.comparison) {
      const [main, detail] = [getValue(candidate)].flat();
      const cell = row.insertCell();
      cell.append(main ?? '');
      if (detail) cell.append(textNode('small', detail));
    }
  }
  target.append(table);
  byId('candidateEvidenceNote').textContent =
    '통행량은 후보에서 직선 100m 이내 도로 중 가장 통행이 많았던 한 구간의 도보 추정 건수예요'
    + (walkVolume ? ' (' + walkPeriod() + ')' : '')
    + '. 부지 정보는 지적도, 도시계획, 건축물대장 기준이에요.'
    + (recommendationReport ? ' 추천은 프로젝트의 면적·용도지역 기준을 적용한 결과예요.' : '')
    + (recommendationReport?.two ? ' 후보별 단독 수혜는 검토 지역에서 해당 후보로만 새로 15분 안에 도달하는 인구예요.' : '')
    + ' 기존 건물 활용, 차량 진입, 부지 확보 및 건립 가능 여부는 추가 확인이 필요해요.';
}

function scenarioRow(slot, detail, result) {
  const { label, color } = scenarioStyles[slot];
  const item = textNode('li', '');
  item.style.setProperty('--scenario-color', color);
  const heading = textNode('strong', '', 'scenario-result-label');
  const dot = textNode('span', '', 'scenario-result-dot');
  dot.setAttribute('aria-hidden', 'true');
  heading.append(dot, document.createTextNode(label));
  const metric = textNode('span', result ? exactTime(result.seconds) : '—', 'scenario-result-metric');
  if (result && result.seconds <= MAX_TIME) metric.classList.add('scenario-pass');
  item.append(heading, metric, textNode('span', detail, 'scenario-detail'));
  return item;
}

function scenarioStart(model, place) {
  if (!model.bounds.contains(place.point)) return null;
  return place.gridId ? gridAccess.originFor(model, place.gridId) : startFor(model.network, model.access, place);
}

function drawScenarioPath(slot, result, start) {
  const { color, dashArray } = scenarioStyles[slot];
  const approach = start.residentialApproach?.path;
  const path = approach ? approach.concat(result.path) : result.path;
  if (slot === 'one') L.polyline(path, {
    renderer: overlay, color: '#6a4c00', weight: 7, opacity: .86, interactive: false,
  }).addTo(paths);
  L.polyline(path, { renderer: overlay, color, dashArray, weight: 5, opacity: .92, interactive: false }).addTo(paths);
}

function renderScenario(fit = false) {
  if (recommendationContext && recommendationContext !== recommendationKey()) clearRecommendation();
  clearMapOverlays();
  const list = byId('scenarioResults');
  list.replaceChildren();
  byId('scenarioClear').hidden = !scenario.one && !scenario.two;
  if (!scenario.origin && !scenario.one && !scenario.two) {
    scenarioEffects = new Map();
    renderScenarioEffects();
    renderCandidateComparison(new Map());
    byId('populationImpact').replaceChildren();
    byId('populationImpactNote').textContent = '';
    byId('currentStart').textContent = '출발지 선택';
    list.append(textNode('li', '출발지를 먼저 검색하거나 지도를 클릭해 주세요.', 'scenario-empty'));
    return;
  }
  byId('currentStart').textContent = scenario.origin?.name ?? '지정 부지 비교';
  const model = activeRouting();
  const { profile, network, access, bounds, speed, walkingSpeed } = model;
  const existing = facilitiesOfType(access, scenario.type);
  const candidates = new Map();
  for (const slot of ['one', 'two']) {
    const candidate = scenario[slot];
    if (candidate) candidates.set(slot, bounds.contains(candidate.point) && routing.snap(network, candidate.point, GATE_SNAP_M));
  }
  const { benefits, effects } = renderPopulationImpact(model, existing, candidates);
  scenarioEffects = effects;
  if (scenario.effect !== 'both' && !effects.has(scenario.effect)) scenario.effect = 'both';
  renderScenarioEffects();
  renderCandidateComparison(benefits);
  if (!scenario.origin) {
    list.append(textNode('li', '후보별 인구 효과를 표시했어요. 특정 지점에서 걸리는 시간도 보려면 출발지를 선택해 주세요.', 'scenario-empty'));
    for (const slot of candidates.keys()) endMarker(scenario[slot], 'scenario-' + slot, scenarioStyles[slot].label);
    if (fit) renderScenarioEffects(true);
    return;
  }
  const origin = endMarker(scenario.origin);
  const start = scenarioStart(model, scenario.origin);
  if (!start) {
    const prompt = scenario.origin.searchPlace
      ? '장소는 찾았어요. 현재 이동 조건으로 확인된 진입로가 없어 실제 출입구를 지도에서 선택해 주세요.'
      : '출발지를 현재 이동 조건의 도로망에 연결할 수 없어요. 다른 출발지를 선택해 주세요.';
    list.append(textNode('li', prompt, 'scenario-empty'));
    if (fit) map.setView(scenario.origin.point, 15, { animate: false });
    return;
  }
  origin.setLatLng(start.residentialApproach?.path[0] ?? start.point);
  const search = routing.explore(network, start, speed, Infinity, walkingSpeed);
  const nearest = nearestScenarioFacility(network, search, existing);
  const baseline = nearest && routing.route(network, search, nearest.access);
  const points = [start.point];
  if (baseline) {
    const { facility } = nearest;
    drawScenarioPath('current', baseline, start);
    const marker = endMarker({ ...facility, point: nearest.access.point }, 'scenario-current', '현재');
    const detail = textNode('div', '', 'place-detail');
    detail.append(textNode('strong', facility.name));
    appendFacilityDetails(detail, facility, nearest.access);
    marker.bindPopup(detail);
    points.push(...baseline.path);
    list.append(scenarioRow('current', facility.name + (baseline.seconds <= MAX_TIME ? ' · 15분 이내' : ' · 15분 초과'), baseline));
  } else {
    list.append(scenarioRow('current', '이 시설 유형으로 연결되는 기존 경로가 없어요.'));
  }

  for (const [slot, destination] of candidates) {
    const candidate = scenario[slot];
    const { label } = scenarioStyles[slot];
    endMarker(candidate, 'scenario-' + slot, label);
    points.push(candidate.point);
    const proposed = destination && routing.route(network, search, destination);
    const place = candidate.fromMap ? '' : candidate.name + ' · ';
    if (!proposed) {
      list.append(scenarioRow(slot, place + '가상 출입구에 연결되는 경로가 없어요.'));
      continue;
    }
    drawScenarioPath(slot, proposed, start);
    points.push(...proposed.path);
    const threshold = proposed.seconds <= MAX_TIME
      ? (!baseline || baseline.seconds > MAX_TIME ? '새로 15분 이내' : '15분 이내')
      : '15분 초과';
    let change = '새 경로 연결';
    if (baseline) {
      const delta = Math.round(baseline.seconds - proposed.seconds);
      if (delta > 0) change = exactTime(delta) + ' 단축';
      else if (delta < 0) change = '기존보다 ' + exactTime(-delta) + ' 더 걸림';
      else change = '기존 시설과 같은 시간';
    }
    list.append(scenarioRow(slot, place + change + ' · ' + threshold, proposed));
  }
  if (fit) {
    const view = L.latLngBounds(points);
    for (const { cell } of analysisByGrid.values()) view.extend(cell.bounds);
    map.fitBounds(view.pad(.22), { animate: false, maxZoom: 16 });
  }
  edgeWarning(scenario.origin.point, profile, speed / network.minTimeFactor);
}

function renderMode() {
  if (state.mode === 'reach') renderReach();
  else if (state.mode === 'coverage') renderCoverage();
  else renderScenario();
}

function setMode(mode) {
  if (mode !== 'scenario' && recommendationRun) clearRecommendation();
  if (state.mode !== mode && analysisByGrid.size) showGridAnalysis();
  if (state.mode !== mode) document.querySelector('.sidebar').scrollTop = 0;
  state.mode = mode;
  const isReach = mode === 'reach';
  const isScenario = mode === 'scenario';
  for (const name of ['reach', 'coverage', 'scenario']) {
    const selected = name === mode;
    const button = byId(name + 'Mode');
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', String(selected));
    byId(name + 'Form').hidden = !selected;
    byId(name + 'Panel').hidden = !selected;
  }
  byId('mapLegend').hidden = !isReach;
  map.getContainer().setAttribute('aria-label', mode === 'coverage'
    ? '15분 접근성을 확인할 격자를 선택하는 지도'
    : '출발 지점을 선택할 수 있는 지도');
  if (isScenario && !scenario.origin && !scenario.one && !scenario.two && state.reach) {
    selectPlace('scenarioOrigin', state.reach, false);
    return;
  }
  renderMode();
}

function choices(query, field, bounds = state.transport === 'foot' ? walkingBounds : null) {
  const key = normalize(query);
  const localKey = key.replace(/^(?:서울(?:특별시)?)?관악구(?=.)/, '');
  if (!key) return [];
  const exact = [], starts = [], others = [];
  for (const entry of searchPlaces) {
    if (bounds && !bounds.contains(entry.point)) continue;
    if (entry.nameKey === key || entry.addressKey === key || entry.aliasKeys.includes(key)
        || (entry.addressKey && entry.addressKey === localKey)) exact.push(entry);
    else if (entry.nameKey.startsWith(key) || entry.aliasKeys.some(alias => alias.startsWith(key))) starts.push(entry);
    else if (entry.nameKey.includes(key) || entry.addressKey.includes(key) || entry.aliasKeys.some(alias => alias.includes(key))) others.push(entry);
  }
  if (field === 'coverageSearch') {
    const complex = exact.findIndex(entry => entry.kind === '아파트 단지' && entry.addressKey === localKey
      && window.GWANAK_PLACE_GRIDS?.[entry.osm]?.length);
    if (complex > 0) exact.unshift(...exact.splice(complex, 1));
  }
  const seen = new Set();
  return [...exact, ...starts, ...others].filter(entry => {
    const distinct = entry.name + '|' + entry.point.map(p => p.toFixed(5)).join(',');
    if (seen.has(distinct)) return false;
    seen.add(distinct);
    return true;
  }).slice(0, 7);
}

const selections = {};
const searchOptionIds = {
  placeSearch: 'placeOptions',
  scenarioOrigin: 'scenarioOriginOptions',
  coverageSearch: 'coverageOptions',
};
function setPlaceInput(field, entry) {
  byId(field).value = entry.name;
  selections[field] = { text: entry.name, entry };
  byId(searchOptionIds[field]).hidden = true;
}

function selectPlace(field, entry, pan = true) {
  if (field === 'coverageSearch') {
    selectCoverageLocation(entry);
    return;
  }
  setPlaceInput(field, entry);
  if (field === 'placeSearch') {
    state.reach = entry;
    if (pan) map.setView(entry.point, Math.max(map.getZoom(), 15), { animate: false });
    renderReach();
  } else {
    scenario.origin = entry;
    renderScenario(pan);
  }
}

function matchInput(field) {
  const value = byId(field).value.trim();
  if (!value) return null;
  const current = selections[field];
  return current?.text === value ? current.entry : choices(value, field)[0] || null;
}

function setupSearch(field, options) {
  const input = byId(field), panel = byId(options);
  function complete() {
    panel.replaceChildren();
    const matches = choices(input.value, field);
    if (input.value.trim() && !matches.length) {
      panel.append(textNode('p', '수록된 이름이나 주소를 찾지 못했어요.', 'suggestion'));
    }
    for (const entry of matches) {
      const button = textNode('button', '', 'suggestion');
      button.type = 'button';
      button.append(textNode('span', entry.name), textNode('small', entry.caption));
      button.addEventListener('click', () => selectPlace(field, entry));
      panel.append(button);
    }
    panel.hidden = !input.value.trim();
  }
  input.addEventListener('input', complete);
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape') panel.hidden = true;
    if (event.key === 'ArrowDown' && !panel.hidden) {
      panel.querySelector('button')?.focus();
      event.preventDefault();
    }
  });
  document.addEventListener('click', event => {
    if (event.target !== input && !panel.contains(event.target)) panel.hidden = true;
  });
}

for (const [field, options] of Object.entries(searchOptionIds)) setupSearch(field, options);

byId('coverageSearch').addEventListener('input', () => { byId('coverageSearchError').hidden = true; });
byId('coverageSearchForm').addEventListener('submit', event => {
  event.preventDefault();
  const place = matchInput('coverageSearch');
  if (place) selectCoverageLocation(place);
  else {
    byId('coverageOptions').hidden = true;
    const error = byId('coverageSearchError');
    error.textContent = '수록된 장소나 주소를 찾지 못했어요. 지도에서 격자를 직접 선택할 수도 있어요.';
    error.hidden = false;
  }
});
byId('coverageLocationClear').addEventListener('click', () => {
  state.coverageLocation = null;
  state.coverageGrid = null;
  delete selections.coverageSearch;
  byId('coverageSearch').value = '';
  byId('coverageSearchError').hidden = true;
  updateCoverageSearchResult();
  renderCoverage();
  byId('coverageSearch').focus();
});
byId('coverageGridChoice').addEventListener('change', event => {
  const cell = analysisByGrid.get(event.target.value)?.cell;
  if (!cell) return;
  state.coverageGrid = cell.grid_id;
  if (!map.getBounds().contains(cell.bounds)) map.panTo(cell.point, { animate: false });
  if (agentRouteVisible) renderCoverage();
  else renderCoverageProfile();
});

function fillFacilityTypes(select, types, selected) {
  select.replaceChildren();
  for (const { id, label } of COVERAGE_CATEGORIES) {
    const options = document.createElement('optgroup');
    options.label = label;
    for (const [value, { group, label: typeLabel }] of types) {
      if (group !== id) continue;
      const option = textNode('option', typeLabel);
      option.value = value;
      options.append(option);
    }
    select.append(options);
  }
  select.value = selected;
}

const scenarioType = byId('scenarioType');
fillFacilityTypes(scenarioType, SCENARIO_FACILITY_TYPES, scenario.type);
scenarioType.addEventListener('change', () => {
  clearRecommendation();
  clearSuggestedCandidates();
  scenario.type = scenarioType.value;
  renderScenario();
});

const coverageType = byId('coverageType');
fillFacilityTypes(coverageType, COVERAGE_MAP_TYPES, state.coverageType);
function selectCoverageType(type) {
  state.coverageType = coverageType.value = type;
  state.coverageGroup = COVERAGE_MAP_TYPES.get(type).group;
  renderCoverage();
}
coverageType.addEventListener('change', () => selectCoverageType(coverageType.value));
byId('coverageRadarOptions').addEventListener('click', event => {
  const button = event.target.closest('button[data-coverage-group]');
  const row = analysisByGrid.get(state.coverageGrid);
  if (!button || !row) return;
  state.coverageGroup = button.dataset.coverageGroup;
  renderCoverageServices(row.cell);
});
byId('coverageServices').addEventListener('click', event => {
  const button = event.target.closest('button[data-coverage-type]');
  if (button) selectCoverageType(button.dataset.coverageType);
});

const scenarioPickers = document.querySelectorAll('[data-scenario-target]');
function setScenarioTarget(target) {
  scenario.target = target;
  for (const picker of scenarioPickers) {
    picker.setAttribute('aria-pressed', String(picker.dataset.scenarioTarget === target));
  }
  byId('scenarioHint').textContent = target === 'origin' ? '지도에서 새 출발지를 찍어 주세요.'
    : '지도에서 ' + scenarioStyles[target].label + '의 가상 출입구를 찍어 주세요.';
}
for (const picker of scenarioPickers) {
  picker.addEventListener('click', () => setScenarioTarget(picker.dataset.scenarioTarget));
}
byId('scenarioForm').addEventListener('submit', event => {
  event.preventDefault();
  const origin = matchInput('scenarioOrigin');
  if (origin) selectPlace('scenarioOrigin', origin);
  else message('수록된 장소를 검색하거나 지도에서 출발지를 직접 선택해 주세요.');
});
byId('recommendCandidates').addEventListener('click', recommendCandidates);
byId('scenarioDemo').addEventListener('click', () => {
  const origin = searchPlaces.find(entry => entry.facility?.id === 'DONG-D3200163' || entry.facility?.id === 'osm-node-4881890753');
  if (!origin) {
    message('난향동 예시에 필요한 출발지 데이터를 찾을 수 없어요.');
    return;
  }
  scenario.type = scenarioType.value = DEFAULT_SCENARIO_TYPE;
  scenario.one = { name: '난향15길 일대', point: [37.4635648, 126.9144407] };
  scenario.two = { name: '원신길 일대', point: [37.4607651, 126.9301048] };
  scenario.effect = 'both';
  setScenarioTarget('one');
  selectPlace('scenarioOrigin', origin);
});
byId('scenarioClear').addEventListener('click', () => {
  scenario.one = scenario.two = null;
  scenario.effect = 'both';
  setScenarioTarget('one');
  renderScenario();
});

byId('reachForm').addEventListener('submit', event => {
  event.preventDefault();
  const entry = matchInput('placeSearch');
  if (entry) selectPlace('placeSearch', entry);
  else message('수록된 시설명이나 주소를 입력하거나 지도에서 위치를 직접 선택해 주세요.');
});
byId('reachMode').addEventListener('click', () => setMode('reach'));
byId('coverageMode').addEventListener('click', () => {
  setMode('coverage');
  if (state.coverageLocation) focusCoverageLocation();
  else wholeDistrict();
});
byId('scenarioMode').addEventListener('click', () => setMode('scenario'));
byId('resetMap').addEventListener('click', wholeDistrict);
filters.addEventListener('click', event => {
  const button = event.target.closest('button[data-group]');
  if (!button) return;
  state.group = button.dataset.group;
  for (const { button: item } of facilityFilters) {
    item.setAttribute('aria-pressed', String(item === button));
  }
  showFacilities();
});
let scheduled = 0;
const transportButtons = document.querySelectorAll('[data-transport]');
const speedSlider = byId('speed');
const stairsToggle = byId('avoidStairs');
stairsToggle.checked = state.avoidStairs;
stairsToggle.addEventListener('change', () => {
  state.avoidStairs = stairsToggle.checked;
  showSpeed();
  cancelAnimationFrame(scheduled);
  setMode(state.mode);
});
function showSpeed() {
  const profile = profiles[state.transport];
  const speed = state.speeds[state.transport].toFixed(profile.digits) + ' ' + profile.unit;
  byId('speedValue').textContent = speed;
  byId('mapTravelConditions').textContent = profile.name + ' · ' + speed
    + ' · ' + (state.avoidStairs ? '계단 제외' : '계단 포함');
}
for (const button of transportButtons) {
  button.addEventListener('click', () => {
    if (state.transport === button.dataset.transport) return;
    cancelAnimationFrame(scheduled);
    state.transport = button.dataset.transport;
    const profile = profiles[state.transport];
    const bicycle = state.transport === 'bicycle';
    for (const item of transportButtons) {
      item.classList.toggle('active', item === button);
      item.setAttribute('aria-pressed', String(item === button));
    }
    byId('speedLabel').textContent = profile.label;
    Object.assign(speedSlider, { min: profile.min, max: profile.max, step: profile.step, value: state.speeds[state.transport] });
    showSpeed();
    byId('bikeNote').hidden = !bicycle;
    byId('walkSlopeNote').hidden = bicycle;
    byId('resultsTitle').textContent = profile.name + ' 15분 내 생활시설';
    byId('mapLegend').setAttribute('aria-label', profile.name + ' 시간 범례');
    if (bicycle) {
      const { nodes, edges } = profile.data;
      bicycleRoads ??= L.polyline(edges.map(([u, v]) => [nodes[u], nodes[v]]), roadStyle);
      fallback.removeLayer(walkingRoads);
      fallback.addLayer(bicycleRoads);
    } else {
      fallback.removeLayer(bicycleRoads);
      fallback.addLayer(walkingRoads);
    }
    map.setMaxBounds((bicycle ? bicycleBounds : walkingBounds).pad(.16));
    addLabels();
    setMode(state.mode);
  });
}
byId('speed').addEventListener('input', event => {
  state.speeds[state.transport] = Number(event.target.value);
  showSpeed();
  cancelAnimationFrame(scheduled);
  scheduled = requestAnimationFrame(renderMode);
});

map.on('click', event => {
  if (state.mode === 'coverage') {
    selectCoverageGrid(event.latlng);
    return;
  }
  const point = [event.latlng.lat, event.latlng.lng];
  const label = point.map(value => value.toFixed(5)).join(', ');
  if (state.mode === 'scenario') {
    const target = scenario.target;
    if (target === 'origin') {
      selectPlace('scenarioOrigin', { name: label, point, fromMap: true }, false);
      setScenarioTarget('one');
    } else {
      scenario[target] = { name: scenarioStyles[target].label, point, fromMap: true };
      if (target === 'one' && !scenario.two) setScenarioTarget('two');
      renderScenario();
    }
    return;
  }
  selectPlace('placeSearch', { name: label, point, fromMap: true }, false);
});
map.on('zoomend', () => pins.eachLayer(marker => marker.setRadius(pinRadius())));
if (state.reach) {
  byId('placeSearch').value = state.reach.name;
  selections.placeSearch = { text: state.reach.name, entry: state.reach };
}
wholeDistrict();
byId('homeLink').addEventListener('click', () => location.reload());
byId('homeLink').addEventListener('keydown', event => {
  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); location.reload(); }
});
const setGridVisible = installPopulationSwitch();
const setWalkVisible = installWalkSwitch();
const mapContainer = map.getContainer();
mapContainer.addEventListener('keydown', event => {
  if (state.mode === 'coverage' && event.target === mapContainer && event.key === 'Enter') {
    selectCoverageGrid(map.getCenter());
  }
});
mapContainer.addEventListener('mousemove', inspectGrid);
mapContainer.addEventListener('click', inspectGrid);
mapContainer.addEventListener('mouseleave', () => gridTooltip.remove());
map.on('movestart', () => gridTooltip.remove());
byId('baseMap').addEventListener('click', () => {
  setGridVisible(false);
  setWalkVisible(false);
});
showSpeed();
renderReach();
installBasemap();
