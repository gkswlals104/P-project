'use strict';

const data = window.GWANAK_DATA;
const routing = window.WalkRouting;
const byId = id => document.getElementById(id);
const status = byId('mapStatus');

if (!data) {
  status.hidden = false;
  status.textContent = '지도 데이터 파일을 찾을 수 없습니다. 저장한 폴더 전체를 함께 열어 주세요.';
  throw new Error('Missing map-data.js');
}

const COLORS = {
  shopping: '#925522', health: '#a13e55', education: '#4765a6',
  culture: '#07806b', civic: '#6b5190',
};
const MAX_TIME = 900;
const BASEMAP_STYLE = 'https://tiles.openfreemap.org/styles/positron';
const BASEMAP_CREDITS = '© <a href="https://openfreemap.org/" target="_blank" rel="noopener">OpenFreeMap</a> · © <a href="https://openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a>';
const GATE_SNAP_M = 45;
const ORIGIN_SNAP_M = 75;
const profiles = {
  foot: { name: '도보', label: '보행 속도', min: 0.8, max: 1.8, step: 0.1, digits: 1, unit: 'm/s', data },
  bicycle: { name: '자전거', label: '자전거 속도', min: 8, max: 15, step: 0.05, digits: 2, unit: 'km/h', data: data.bicycle },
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

function textNode(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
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
const searchPlaces = [];
for (const facility of facilities) {
  const { name, point, address, type } = facility;
  searchPlaces.push({ name, point, address, caption: type, facility, aliases: facility.aliases });
  for (const entrance of facility.accessRecords || []) {
    if (entrance.role !== 'separate') continue;
    searchPlaces.push({ name: name + ' ' + entrance.name, point: entrance.point, address, caption: type,
      facility, entrance, aliases: facility.aliases?.map(alias => alias + ' ' + entrance.name) });
  }
}
const distinctAddresses = new Set();
for (const [name, lat, lon] of [...data.addresses, ...data.bicycle.addresses]) {
  if (distinctAddresses.has(name)) continue;
  distinctAddresses.add(name);
  searchPlaces.push({ name, point: [lat, lon], address: '', caption: '지도 위치' });
}
searchPlaces.unshift({ name: '신림역 4번 출구', point: data.start, address: '', caption: '지하철 출입구' });

function normalize(value) {
  return String(value || '').toLowerCase().replace(/[\s·.,()-]/g, '');
}
for (const entry of searchPlaces) {
  entry.nameKey = normalize(entry.name);
  entry.addressKey = normalize(entry.address);
  entry.aliasKeys = (entry.aliases || []).map(normalize);
}

const state = {
  mode: 'reach', transport: 'foot', speeds: { foot: 1.4, bicycle: 11.35 }, group: 'all',
  avoidStairs: false,
  reach: searchPlaces[0], from: searchPlaces[0], to: null,
  routeTarget: 'destinationSearch', found: [],
};

function activeRouting() {
  const profile = profiles[state.transport];
  const bicycle = state.transport === 'bicycle';
  const bounds = bicycle ? bicycleBounds : walkingBounds;
  const model = state.avoidStairs ? (profile.withoutStairs ??= {}) : profile;
  const network = model.network ??= routing.makeNetwork(profile.data.nodes, profile.data.edges, { avoidStairs: state.avoidStairs });
  const access = model.access ??= new Map((bicycle ? facilities : data.facilities).map(facility => [
    facility, facility.entrances.map(point => routing.snap(network, point, GATE_SNAP_M)).filter(Boolean),
  ]));
  const speed = bicycle ? state.speeds.bicycle / 3.6 : state.speeds.foot;
  return { profile, network, access, bounds, speed, walkingSpeed: bicycle ? Math.min(state.speeds.foot, speed) : speed };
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

function endMarker(place, kind = 'origin') {
  const label = kind === 'origin' ? '출발' : '도착';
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

function startFor(network, access, place) {
  if (place.entrance) return routing.snap(network, place.point, GATE_SNAP_M);
  if (place.facility?.accessRecords) return access.get(place.facility)?.[0];
  return routing.snap(network, place.point, ORIGIN_SNAP_M);
}

function entranceLabel(facility, access) {
  if (!access) return '';
  return facility.accessRecords?.find(record => record.role !== 'reference'
    && record.point[0] === access.point[0] && record.point[1] === access.point[1])?.name || '';
}

function openFacilityRoute(facility, entrance) {
  setMode('route', false);
  state.from = state.reach;
  state.to = searchPlaces.find(p => p.facility === facility && p.entrance === entrance);
  byId('originSearch').value = state.from.name;
  byId('destinationSearch').value = state.to.name;
  selections.originSearch = { text: state.from.name, entry: state.from };
  selections.destinationSearch = { text: state.to.name, entry: state.to };
  renderRoute(true);
}

function appendFacilityDetails(container, facility, access, offerRoutes = false) {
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
    if (offerRoutes && entrance.role === 'separate') {
      const button = textNode('button', '이 지점까지 길찾기');
      button.type = 'button';
      button.addEventListener('click', () => openFacilityRoute(facility, entrance));
      item.append(button);
    }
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
  appendFacilityDetails(content, f, entry.access, true);
  const action = textNode('button', '이 시설까지 길찾기');
  action.type = 'button';
  action.addEventListener('click', () => openFacilityRoute(f));
  content.append(action);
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
    list.append(textNode('li', '이 조건으로 도달 가능한 수록 시설이 없어요.', 'empty'));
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
    button.append(name, textNode('small', f.type),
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

function clearMapOverlays() {
  paths.clearLayers();
  pins.clearLayers();
  endpoints.clearLayers();
  map.closePopup();
  message('');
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
  byId('currentStart').textContent = state.reach.name;
  const marker = endMarker(state.reach);
  const { profile, network, access, bounds, speed, walkingSpeed } = activeRouting();
  const start = startFor(network, access, state.reach);
  if (state.reach.facility) {
    const content = textNode('div', '', 'place-detail');
    content.append(textNode('strong', state.reach.name));
    appendFacilityDetails(content, state.reach.facility, null, true);
    marker.bindPopup(content);
  }
  if (state.reach.facility?.entrances.length === 0) {
    message(state.reach.facility.detail);
    showFacilities();
    return;
  }
  if (!start || !bounds.contains(state.reach.point)) {
    message(state.avoidStairs && bounds.contains(state.reach.point)
      ? '이 위치에서 계단을 피할 수 있는 연결로를 찾지 못했어요. 다른 출발점을 선택해 주세요.'
      : '이 위치에서 ' + profile.name + '로 연결할 길을 찾지 못했어요. 지도에 보이는 길 가까이를 눌러 주세요.');
    showFacilities();
    return;
  }
  marker.setLatLng(start.point);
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
  edgeWarning(state.reach.point, profile, speed);
}

function renderRoute(fit = false) {
  clearMapOverlays();
  const info = byId('routeResult');
  info.replaceChildren();
  const originMarker = state.from ? endMarker(state.from) : null;
  const destinationMarker = state.to ? endMarker(state.to, 'destination') : null;
  byId('currentStart').textContent = state.from?.name || '출발지 선택';
  const { profile, network, access, bounds, speed, walkingSpeed } = activeRouting();
  if (!state.from || !state.to) {
    info.textContent = '두 지점을 정하면 ' + profile.name + ' 경로와 예상 시간이 표시돼요.';
    return;
  }
  if (!bounds.contains(state.from.point) || !bounds.contains(state.to.point)) {
    info.textContent = '출발지와 목적지를 도로 자료 범위 안에서 선택해 주세요.';
    return;
  }
  const held = [state.from, state.to].find(place => place.facility?.entrances.length === 0);
  if (held) {
    const detail = textNode('div', '', 'place-detail');
    detail.append(textNode('strong', held.name));
    appendFacilityDetails(detail, held.facility);
    info.append(detail);
    return;
  }
  const from = startFor(network, access, state.from);
  if (!from) {
    info.textContent = state.avoidStairs ? '출발지 주변에서 계단을 피할 수 있는 연결로를 찾지 못했어요.'
      : '출발지 주변에서 ' + profile.name + '로 연결할 길을 찾지 못했어요.';
    return;
  }
  const search = routing.explore(network, from, speed, Infinity, walkingSpeed);
  const to = state.to.facility && !state.to.entrance ? timeTo(network, search, access.get(state.to.facility) || [])?.access
    : routing.snap(network, state.to.point, GATE_SNAP_M);
  const result = to && routing.route(network, search, to);
  if (!result) {
    info.textContent = state.avoidStairs ? '두 지점 사이에 계단을 피할 수 있는 경로를 찾지 못했어요.'
      : '두 지점 사이 연결된 ' + profile.name + ' 경로를 찾지 못했어요.';
    return;
  }
  originMarker.setLatLng(from.point);
  destinationMarker.setLatLng(to.point);
  info.append(textNode('div', exactTime(result.seconds) + ' · ' + Math.round(result.distance).toLocaleString('ko-KR') + 'm', 'route-metrics'));
  info.append(textNode('p', state.from.name + ' → ' + state.to.name));
  if (state.to.facility) {
    const detail = textNode('div', '', 'place-detail');
    appendFacilityDetails(detail, state.to.facility, to);
    info.append(detail);
  }
  L.polyline(result.path, { renderer: overlay, color: '#fff', weight: 8, interactive: false }).addTo(paths);
  const route = L.polyline(result.path, { renderer: overlay, color: '#086e77', weight: 5, interactive: false }).addTo(paths);
  if (fit) map.fitBounds(route.getBounds().pad(.24), { animate: false, maxZoom: 16 });
}

function setMode(mode, render = true) {
  state.mode = mode;
  const isReach = mode === 'reach';
  for (const [button, selected] of [[byId('reachMode'), isReach], [byId('routeMode'), !isReach]]) {
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', String(selected));
  }
  byId('reachForm').hidden = !isReach;
  byId('routeForm').hidden = isReach;
  byId('reachPanel').hidden = !isReach;
  byId('routePanel').hidden = isReach;
  byId('mapLegend').hidden = !isReach;
  byId('hint').textContent = isReach ? '지도에서 원하는 지점을 클릭해도 출발점을 설정할 수 있어요.'
    : '입력란을 먼저 선택하면 지도에서 출발지나 목적지를 찍을 수 있어요.';
  if (render) {
    if (isReach) renderReach();
    else renderRoute();
  }
}

function choices(query) {
  const key = normalize(query);
  if (!key) return [];
  const exact = [], starts = [], others = [];
  for (const entry of searchPlaces) {
    if (state.transport === 'foot' && !walkingBounds.contains(entry.point)) continue;
    if (entry.nameKey === key || entry.addressKey === key || entry.aliasKeys.includes(key)) exact.push(entry);
    else if (entry.nameKey.startsWith(key) || entry.aliasKeys.some(alias => alias.startsWith(key))) starts.push(entry);
    else if (entry.nameKey.includes(key) || entry.addressKey.includes(key) || entry.aliasKeys.some(alias => alias.includes(key))) others.push(entry);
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
function selectPlace(field, entry, pan = true) {
  byId(field).value = entry.name;
  selections[field] = { text: entry.name, entry };
  byId({ placeSearch: 'placeOptions', originSearch: 'originOptions', destinationSearch: 'destinationOptions' }[field]).hidden = true;
  if (field === 'placeSearch') {
    state.reach = entry;
    if (!state.to) {
      state.from = entry;
      byId('originSearch').value = entry.name;
      selections.originSearch = { text: entry.name, entry };
    }
    if (pan) map.setView(entry.point, Math.max(map.getZoom(), 15), { animate: false });
    renderReach();
  } else {
    if (field === 'originSearch') state.from = entry;
    else state.to = entry;
    state.routeTarget = field === 'originSearch' ? 'destinationSearch' : 'originSearch';
    if (pan && (!state.from || !state.to)) map.panTo(entry.point);
    renderRoute(pan);
  }
}

function matchInput(field) {
  const value = byId(field).value.trim();
  if (!value) return null;
  const current = selections[field];
  return current?.text === value ? current.entry : choices(value)[0] || null;
}

function setupSearch(field, options) {
  const input = byId(field), panel = byId(options);
  function complete() {
    panel.replaceChildren();
    const matches = choices(input.value);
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
  input.addEventListener('focus', () => {
    if (field !== 'placeSearch') state.routeTarget = field;
  });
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

setupSearch('placeSearch', 'placeOptions');
setupSearch('originSearch', 'originOptions');
setupSearch('destinationSearch', 'destinationOptions');

byId('reachForm').addEventListener('submit', event => {
  event.preventDefault();
  const entry = matchInput('placeSearch');
  if (entry) selectPlace('placeSearch', entry);
  else message('수록된 시설명이나 주소를 입력하거나 지도에서 위치를 직접 선택해 주세요.');
});
byId('routeForm').addEventListener('submit', event => {
  event.preventDefault();
  const origin = matchInput('originSearch'), destination = matchInput('destinationSearch');
  if (!origin || !destination) {
    byId('routeResult').textContent = '출발지와 목적지를 검색 결과에서 고르거나 지도에서 각각 선택해 주세요.';
    return;
  }
  state.from = origin;
  state.to = destination;
  renderRoute(true);
});

byId('reachMode').addEventListener('click', () => setMode('reach'));
byId('routeMode').addEventListener('click', () => setMode('route'));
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
  cancelAnimationFrame(scheduled);
  setMode(state.mode);
});
function showSpeed() {
  const profile = profiles[state.transport];
  byId('speedValue').textContent = state.speeds[state.transport].toFixed(profile.digits) + ' ' + profile.unit;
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
    byId('resultsTitle').textContent = profile.name + ' 15분 내 생활시설';
    byId('routeTitle').textContent = profile.name + ' 경로';
    byId('mapLegend').setAttribute('aria-label', profile.name + ' 시간 범례');
    if (bicycle) {
      const { nodes, edges } = data.bicycle;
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
  scheduled = requestAnimationFrame(() => state.mode === 'reach' ? renderReach() : renderRoute());
});

map.on('click', event => {
  const point = [event.latlng.lat, event.latlng.lng];
  const label = point.map(value => value.toFixed(5)).join(', ');
  const field = state.mode === 'reach' ? 'placeSearch' : state.routeTarget;
  selectPlace(field, { name: label, point, fromMap: true }, false);
});
map.on('zoomend', () => pins.eachLayer(marker => marker.setRadius(pinRadius())));
byId('placeSearch').value = state.reach.name;
byId('originSearch').value = state.from.name;
selections.placeSearch = { text: state.reach.name, entry: state.reach };
selections.originSearch = selections.placeSearch;
map.setView(data.start, 15);
renderReach();
installBasemap();
