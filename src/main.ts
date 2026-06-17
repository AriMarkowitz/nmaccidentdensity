import { VisQuill } from '@visquill/visquill-gdk'
import type { RvgGraphic, RvgGroup } from '@visquill/visquill-gdk'
import { unzipSync } from 'fflate'

declare const L: any

// ─── Types ───────────────────────────────────────────────────────────────────

interface LatLon { lat: number; lon: number }

interface RoadSegment {
  id: number
  coords: LatLon[]
  name: string
  distance_m: number
}

interface Crash {
  lat: number
  lon: number
  fatals: number
  year: number
  route: string
}

interface SegmentDensity {
  seg: RoadSegment
  count: number
  fatals: number
  density: number  // fatal crashes per km
}

// ─── Constants ───────────────────────────────────────────────────────────────

const NM_BBOX = '31.33,-109.05,37.0,-103.0'
const OVERPASS_API = 'https://overpass-api.de/api/interpreter'
const BUFFER_DEG = 0.005

// FARS years to load (most recent available)
const FARS_YEARS = [2020, 2021, 2022]

// ─── State ───────────────────────────────────────────────────────────────────

let map: any = null
let rvg: RvgGraphic | null = null
let canvas: RvgGroup | null = null
let crashData: Crash[] = []
let currentSegments: RoadSegment[] = []
let currentDensities: SegmentDensity[] = []
let hoveredSegIdx = -1

// ─── DOM refs ────────────────────────────────────────────────────────────────

const routeInput   = document.getElementById('route-input')   as HTMLInputElement
const searchBtn    = document.getElementById('search-btn')    as HTMLButtonElement
const acList       = document.getElementById('autocomplete-list') as HTMLDivElement
const titleText    = document.getElementById('title-text')    as HTMLElement
const titleSub     = document.getElementById('title-subtitle') as HTMLElement
const statsPill    = document.getElementById('stats-pill')    as HTMLDivElement
const tooltipEl    = document.getElementById('tooltip')       as HTMLDivElement
const loadingEl    = document.getElementById('loading')       as HTMLDivElement
const loadingMsg   = document.getElementById('loading-msg')   as HTMLSpanElement
const errorEl      = document.getElementById('error-msg')     as HTMLDivElement
const uploadBtn    = document.getElementById('upload-btn')    as HTMLButtonElement
const uploadInput  = document.getElementById('upload-input')  as HTMLInputElement
const vizOverlay   = document.getElementById('viz-overlay')   as HTMLDivElement

// ─── Leaflet bootstrap ───────────────────────────────────────────────────────

async function loadLeaflet(): Promise<void> {
  if (typeof L !== 'undefined') return
  await Promise.all([
    loadScript('https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'),
    loadStyle('https://unpkg.com/leaflet@1.9.4/dist/leaflet.css'),
  ])
}

function loadScript(src: string): Promise<void> {
  return new Promise((res, rej) => {
    const s = document.createElement('script')
    s.src = src; s.onload = () => res(); s.onerror = rej
    document.head.appendChild(s)
  })
}

function loadStyle(href: string): Promise<void> {
  return new Promise(res => {
    const l = document.createElement('link')
    l.rel = 'stylesheet'; l.href = href; l.onload = () => res()
    document.head.appendChild(l)
  })
}

function initMap() {
  if (map) return
  map = L.map('map', {
    zoomControl: true,
    attributionControl: true,
  }).setView([34.5, -106.0], 7)

  L.tileLayer(
    'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
    {
      attribution: '&copy; <a href="https://openstreetmap.org/">OpenStreetMap</a> &copy; <a href="https://carto.com/">CARTO</a>',
      maxZoom: 19,
    }
  ).addTo(map)

  map.on('moveend zoomend', () => {
    if (currentDensities.length > 0) drawBars(currentDensities)
  })
}

// ─── Visquill overlay ─────────────────────────────────────────────────────────

function initViz() {
  if (rvg) { rvg.dispose(); rvg = null; canvas = null }
  vizOverlay.innerHTML = ''
  rvg = VisQuill.create(vizOverlay, 'nm-')
  canvas = rvg.canvas
}

// ─── FARS crash data ──────────────────────────────────────────────────────────

async function loadFARS(): Promise<Crash[]> {
  const all: Crash[] = []
  for (const year of FARS_YEARS) {
    try {
      const url = `https://static.nhtsa.gov/nhtsa/downloads/FARS/${year}/National/FARS${year}NationalCSV.zip`
      const resp = await fetch(url)
      if (!resp.ok) continue
      const buf = await resp.arrayBuffer()
      const crashes = await parseFARSZip(buf, year)
      all.push(...crashes)
    } catch { /* skip year */ }
  }
  return all
}

async function parseFARSZip(buf: ArrayBuffer, year: number): Promise<Crash[]> {
  const uint8 = new Uint8Array(buf)
  const unzipped = unzipSync(uint8)

  // Find accident.csv (case-insensitive)
  const key = Object.keys(unzipped).find(k => k.toLowerCase().endsWith('accident.csv'))
  if (!key) return []

  const csvBytes = unzipped[key]
  const text = new TextDecoder().decode(csvBytes)
  return parseFARSAccidentCSV(text, year)
}

function parseFARSAccidentCSV(csv: string, year: number): Crash[] {
  const lines = csv.split('\n')
  if (lines.length < 2) return []

  const headers = lines[0].replace(/^﻿/, '').split(',').map(h => h.trim().toUpperCase())
  const col = (name: string) => headers.indexOf(name)

  const stateCol   = col('STATE')
  const latCol     = col('LATITUDE')
  const lonCol     = col('LONGITUD')
  const fatalsCol  = col('FATALS')
  const twayCol    = col('TWAY_ID')

  const crashes: Crash[] = []

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line) continue
    const parts = line.split(',')
    if (parts[stateCol]?.trim() !== '35') continue  // 35 = New Mexico

    const lat = parseFloat(parts[latCol])
    const lon = parseFloat(parts[lonCol])
    if (!isFinite(lat) || !isFinite(lon)) continue
    if (lat < 31 || lat > 37 || lon < -109.1 || lon > -103) continue

    crashes.push({
      lat,
      lon,
      fatals: parseInt(parts[fatalsCol]) || 1,
      year,
      route: parts[twayCol]?.trim() ?? '',
    })
  }

  return crashes
}

// ─── Overpass road query ──────────────────────────────────────────────────────

async function queryRoad(term: string): Promise<RoadSegment[]> {
  const query = buildOverpassQuery(term.trim())
  const resp = await fetch(OVERPASS_API, {
    method: 'POST',
    body: 'data=' + encodeURIComponent(query),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  })
  if (!resp.ok) throw new Error(`Overpass error: ${resp.status}`)
  const json = await resp.json()
  return parseOverpassWays(json)
}

function buildOverpassQuery(t: string): string {
  const interstate = t.match(/^i[-\s]?(\d+)$/i)
  if (interstate) {
    return `[out:json][timeout:30];
(
  way["highway"]["ref"~"I ${interstate[1]}",i](${NM_BBOX});
  way["highway"]["ref"~"I-${interstate[1]}",i](${NM_BBOX});
);
out geom;`
  }
  const us = t.match(/^us[-\s]?(\d+[a-z]?)$/i)
  if (us) {
    return `[out:json][timeout:30];
(
  way["highway"]["ref"~"US ${us[1]}",i](${NM_BBOX});
  way["highway"]["ref"~"US-${us[1]}",i](${NM_BBOX});
);
out geom;`
  }
  const nm = t.match(/^(?:nm|sr|nm-sr)[-\s]?(\d+[a-z]?)$/i)
  if (nm) {
    return `[out:json][timeout:30];
(
  way["highway"]["ref"~"NM ${nm[1]}",i](${NM_BBOX});
  way["highway"]["ref"~"NM-${nm[1]}",i](${NM_BBOX});
);
out geom;`
  }
  return `[out:json][timeout:30];
(
  way["highway"]["name"~"${escapeOverpass(t)}",i](${NM_BBOX});
);
out geom;`
}

function escapeOverpass(s: string): string {
  return s.replace(/[\\[\](){}.*+?^$|]/g, '\\$&')
}

function parseOverpassWays(json: any): RoadSegment[] {
  if (!json.elements) return []
  return (json.elements as any[])
    .filter(e => e.type === 'way' && e.geometry?.length >= 2)
    .map(e => {
      const coords: LatLon[] = e.geometry.map((g: any) => ({ lat: g.lat, lon: g.lon }))
      return {
        id: e.id,
        coords,
        name: e.tags?.name ?? e.tags?.ref ?? 'Unknown',
        distance_m: haversinePolylineMetres(coords),
      }
    })
    .filter(s => s.distance_m > 10)
}

// ─── Density computation ──────────────────────────────────────────────────────

function computeDensity(segments: RoadSegment[], crashes: Crash[]): SegmentDensity[] {
  return segments.map(seg => {
    const nearby = crashes.filter(c => isNearSegment(c, seg, BUFFER_DEG))
    const fatals = nearby.reduce((s, c) => s + c.fatals, 0)
    const density = fatals / (seg.distance_m / 1000 + 0.001)
    return { seg, count: nearby.length, fatals, density }
  })
}

function isNearSegment(c: Crash, seg: RoadSegment, bufDeg: number): boolean {
  const lats = seg.coords.map(p => p.lat)
  const lons = seg.coords.map(p => p.lon)
  const minLat = Math.min(...lats) - bufDeg
  const maxLat = Math.max(...lats) + bufDeg
  const minLon = Math.min(...lons) - bufDeg
  const maxLon = Math.max(...lons) + bufDeg
  if (c.lat < minLat || c.lat > maxLat || c.lon < minLon || c.lon > maxLon) return false
  for (let i = 0; i < seg.coords.length - 1; i++) {
    if (ptSegDeg(c, seg.coords[i], seg.coords[i + 1]) < bufDeg) return true
  }
  return false
}

function ptSegDeg(p: Crash, a: LatLon, b: LatLon): number {
  const dx = b.lon - a.lon, dy = b.lat - a.lat
  const len2 = dx * dx + dy * dy
  if (len2 === 0) return Math.hypot(p.lat - a.lat, p.lon - a.lon)
  const t = Math.max(0, Math.min(1, ((p.lon - a.lon) * dx + (p.lat - a.lat) * dy) / len2))
  return Math.hypot(p.lat - (a.lat + t * dy), p.lon - (a.lon + t * dx))
}

// ─── Coordinate projection helpers ───────────────────────────────────────────

function latLonToScreen(lat: number, lon: number): { x: number; y: number } {
  const pt = map.latLngToContainerPoint([lat, lon])
  return { x: pt.x, y: pt.y }
}

// ─── Draw bars on map ─────────────────────────────────────────────────────────
// Each segment gets a bar that:
//   - is anchored at the segment's midpoint on screen
//   - grows perpendicular to the road in the northeast direction
//   - width = proportional to segment length
//   - height = proportional to crash density

const MAX_BAR_PX = 160   // max bar height in screen pixels
const MIN_BAR_PX = 2
const GRID_LINES = [0.25, 0.5, 0.75, 1.0]

function drawBars(densities: SegmentDensity[]) {
  if (!canvas || !rvg) return
  if (densities.length === 0) return

  // Dispose and reinit the overlay so we get a clean slate each render
  initViz()
  if (!canvas) return

  const svgEl = getSvgRoot()
  if (!svgEl) return

  const maxDensity = Math.max(...densities.map(d => d.density), 0.001)

  // Draw road line
  drawRoadPolyline(densities)

  // Draw grid arcs
  drawGridArcs(densities, maxDensity, svgEl)

  // Draw bars — iterate over each segment
  for (let i = 0; i < densities.length; i++) {
    const d = densities[i]
    if (d.density === 0) continue

    const screenPts = d.seg.coords.map(c => latLonToScreen(c.lat, c.lon))
    if (screenPts.length < 2) continue

    // Project the entire segment as bars
    drawSegmentBars(d, screenPts, maxDensity, i)
  }
}

function drawRoadPolyline(densities: SegmentDensity[]) {
  if (!canvas) return
  const allCoords = densities.flatMap(d => d.seg.coords)
  if (allCoords.length < 2) return
  const pts = allCoords.map(c => latLonToScreen(c.lat, c.lon))
  const roadEl = document.createElementNS('http://www.w3.org/2000/svg', 'polyline')
  roadEl.setAttribute('points', pts.map(p => `${p.x},${p.y}`).join(' '))
  roadEl.setAttribute('class', 'nm-road-line')
  getSvgRoot()?.appendChild(roadEl)
}

function drawSegmentBars(
  d: SegmentDensity,
  screenPts: { x: number; y: number }[],
  maxDensity: number,
  segIdx: number
) {
  const svgRoot = getSvgRoot()
  if (!svgRoot) return

  const barH = MIN_BAR_PX + (d.density / maxDensity) * (MAX_BAR_PX - MIN_BAR_PX)

  // For each edge in this segment, draw a bar
  for (let i = 0; i < screenPts.length - 1; i++) {
    const p0 = screenPts[i], p1 = screenPts[i + 1]
    const dx = p1.x - p0.x, dy = p1.y - p0.y
    const len = Math.hypot(dx, dy)
    if (len < 1) continue

    // Unit tangent and northeast-biased normal
    const tx = dx / len, ty = dy / len
    const nx = -ty, ny = tx  // left normal

    // Pick the normal pointing more toward northeast (positive x, negative y in screen coords)
    // Screen: x increases east, y increases south. Northeast = x+, y-
    const neScore = nx - ny   // larger = more northeast
    const flipScore = -nx + ny
    const [finalNx, finalNy] = neScore >= flipScore ? [nx, ny] : [-nx, -ny]

    // Bar footprint: from p0 to p1, extruded by barH in normal direction
    const x0 = p0.x, y0 = p0.y
    const x1 = p1.x, y1 = p1.y
    const x2 = p1.x + finalNx * barH, y2 = p1.y + finalNy * barH
    const x3 = p0.x + finalNx * barH, y3 = p0.y + finalNy * barH

    const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon')
    poly.setAttribute('points', `${x0},${y0} ${x1},${y1} ${x2},${y2} ${x3},${y3}`)
    poly.setAttribute('class', 'nm-bar')
    poly.dataset.segIdx = String(segIdx)

    poly.addEventListener('mouseenter', (e) => {
      hoveredSegIdx = segIdx
      showTooltip(e as MouseEvent, d)
    })
    poly.addEventListener('mousemove', (e) => showTooltip(e as MouseEvent, d))
    poly.addEventListener('mouseleave', () => {
      hoveredSegIdx = -1
      hideTooltip()
    })

    svgRoot.appendChild(poly)
  }
}

function drawGridArcs(
  densities: SegmentDensity[],
  maxDensity: number,
  svgEl: SVGSVGElement
) {
  if (maxDensity === 0) return

  // Find a representative midpoint to anchor grid arcs — use the map center of the route
  const allCoords = densities.flatMap(d => d.seg.coords)
  const midCoord = allCoords[Math.floor(allCoords.length / 2)]
  const mid = latLonToScreen(midCoord.lat, midCoord.lon)

  for (const frac of GRID_LINES) {
    const radius = frac * MAX_BAR_PX
    const val = (frac * maxDensity).toFixed(2)

    // Draw a simple arc: a partial circle centered at road midpoint
    // We draw from angle -30° to +60° (northeast quadrant + some)
    const arc = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    const startAngle = -Math.PI * 0.7
    const endAngle = -Math.PI * 0.1
    const sx = mid.x + Math.cos(startAngle) * radius
    const sy = mid.y + Math.sin(startAngle) * radius
    const ex = mid.x + Math.cos(endAngle) * radius
    const ey = mid.y + Math.sin(endAngle) * radius
    arc.setAttribute('d', `M ${sx} ${sy} A ${radius} ${radius} 0 0 1 ${ex} ${ey}`)
    arc.setAttribute('class', 'nm-grid-arc')
    svgEl.appendChild(arc)

    // Label at end of arc
    const label = document.createElementNS('http://www.w3.org/2000/svg', 'text')
    label.setAttribute('x', String(ex + 4))
    label.setAttribute('y', String(ey + 4))
    label.setAttribute('class', 'nm-grid-label')
    label.textContent = val
    svgEl.appendChild(label)
  }
}

function getSvgRoot(): SVGSVGElement | null {
  return vizOverlay.querySelector('svg')
}

// ─── Tooltip ──────────────────────────────────────────────────────────────────

function showTooltip(e: MouseEvent, d: SegmentDensity) {
  const km = (d.seg.distance_m / 1000).toFixed(2)
  tooltipEl.innerHTML = `
    <div class="tooltip-title">${d.seg.name}</div>
    <div class="tooltip-row">Fatal crashes: <strong>${d.count}</strong></div>
    <div class="tooltip-row">Fatalities: <strong>${d.fatals}</strong></div>
    <div class="tooltip-row">Density: <strong>${d.density.toFixed(2)}/km</strong></div>
    <div class="tooltip-row">Segment: <strong>${km} km</strong></div>
  `
  tooltipEl.classList.add('visible')
  moveTooltip(e)
}

function moveTooltip(e: MouseEvent) {
  tooltipEl.style.left = e.clientX + 14 + 'px'
  tooltipEl.style.top = e.clientY - 10 + 'px'
}

function hideTooltip() {
  tooltipEl.classList.remove('visible')
}

// ─── Autocomplete ─────────────────────────────────────────────────────────────

let acTimer: ReturnType<typeof setTimeout> | null = null

routeInput.addEventListener('input', () => {
  if (acTimer) clearTimeout(acTimer)
  const val = routeInput.value.trim()
  if (val.length < 3) { acList.innerHTML = ''; return }
  acTimer = setTimeout(() => fetchAutocomplete(val), 350)
})

async function fetchAutocomplete(q: string) {
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&countrycodes=us&viewbox=-109.05,31.33,-103.0,37.0&bounded=1&q=${encodeURIComponent(q)}&limit=5`
    const resp = await fetch(url, {
      headers: { 'Accept-Language': 'en', 'User-Agent': 'NMAccidentViewer/1.0' },
    })
    if (!resp.ok) return
    const results = await resp.json() as any[]
    acList.innerHTML = ''
    for (const r of results) {
      const item = document.createElement('div')
      item.className = 'autocomplete-item'
      item.textContent = r.display_name
      item.addEventListener('click', () => {
        routeInput.value = r.name ?? q
        acList.innerHTML = ''
        runSearch(r.name ?? q)
      })
      acList.appendChild(item)
    }
  } catch { /* ignore */ }
}

document.addEventListener('click', e => {
  if (!(e.target as HTMLElement).closest('#search-bar')) acList.innerHTML = ''
})

// ─── File upload (for NMDOT data when it arrives) ─────────────────────────────

uploadBtn.addEventListener('click', () => uploadInput.click())
uploadInput.addEventListener('change', async () => {
  const file = uploadInput.files?.[0]
  if (!file) return
  try {
    setLoading(true, 'Loading crash data file…')
    const text = await file.text()
    let crashes: Crash[]
    if (file.name.toLowerCase().endsWith('.csv')) {
      crashes = parseUploadedCSV(text)
    } else {
      crashes = parseUploadedGeoJSON(text)
    }
    if (crashes.length === 0) throw new Error('No valid crash records found in file.')
    crashData = crashes
    setError('')
    showError(`Loaded ${crashes.length} crashes from ${file.name}`)
    // Re-run current search with new data if we have a route
    if (currentSegments.length > 0) {
      const densities = computeDensity(currentSegments, crashData)
      currentDensities = densities
      drawBars(densities)
      updateStats(densities)
    }
  } catch (err: any) {
    showError(err.message)
  } finally {
    setLoading(false)
    uploadInput.value = ''
  }
})

function parseUploadedCSV(text: string): Crash[] {
  const lines = text.split('\n')
  if (lines.length < 2) return []
  const headers = lines[0].replace(/^﻿/, '').split(',').map(h => h.trim().toUpperCase())

  // Try to find lat/lon columns with common names
  const latCol = findCol(headers, ['LATITUDE', 'LAT', 'Y', 'CRASH_LAT'])
  const lonCol = findCol(headers, ['LONGITUD', 'LONGITUDE', 'LON', 'LONG', 'X', 'CRASH_LON'])
  const fatalsCol = findCol(headers, ['FATALS', 'FATALITIES', 'FATAL', 'SEVERITY', 'CRASH_SEVERITY'])
  const yearCol = findCol(headers, ['YEAR', 'CRASH_YEAR', 'CALYEAR'])

  if (latCol < 0 || lonCol < 0) throw new Error('CSV must have latitude and longitude columns.')

  const crashes: Crash[] = []
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(',')
    const lat = parseFloat(parts[latCol])
    const lon = parseFloat(parts[lonCol])
    if (!isFinite(lat) || !isFinite(lon)) continue
    crashes.push({
      lat, lon,
      fatals: fatalsCol >= 0 ? (parseInt(parts[fatalsCol]) || 1) : 1,
      year: yearCol >= 0 ? (parseInt(parts[yearCol]) || 0) : 0,
      route: '',
    })
  }
  return crashes
}

function findCol(headers: string[], candidates: string[]): number {
  for (const c of candidates) {
    const i = headers.indexOf(c)
    if (i >= 0) return i
  }
  return -1
}

function parseUploadedGeoJSON(text: string): Crash[] {
  const json = JSON.parse(text)
  const features = json.type === 'FeatureCollection' ? json.features : [json]
  return features.flatMap((f: any) => {
    const g = f.geometry
    const p = f.properties ?? {}
    if (!g?.coordinates) return []
    const [lon, lat] = g.coordinates
    if (!isFinite(lat) || !isFinite(lon)) return []
    return [{
      lat, lon,
      fatals: p.FATALS ?? p.fatals ?? p.FATALITIES ?? p.severity ?? 1,
      year: p.YEAR ?? p.crash_year ?? 0,
      route: p.TWAY_ID ?? p.route ?? '',
    }]
  })
}

// ─── Search ────────────────────────────────────────────────────────────────────

searchBtn.addEventListener('click', () => runSearch(routeInput.value.trim()))
routeInput.addEventListener('keydown', e => { if (e.key === 'Enter') runSearch(routeInput.value.trim()) })

async function runSearch(term: string) {
  if (!term) return
  acList.innerHTML = ''
  setLoading(true, 'Fetching road geometry…')
  setError('')

  try {
    const segments = await queryRoad(term)
    if (segments.length === 0) {
      throw new Error(`No roads found for "${term}" in New Mexico. Try: I-25, US-285, NM-14, or a street name.`)
    }
    currentSegments = segments

    if (crashData.length === 0) {
      setLoading(true, 'Loading FARS crash data…')
      crashData = await loadFARS()
      if (crashData.length === 0) throw new Error('Could not load FARS crash data. Upload a data file instead.')
    }

    const densities = computeDensity(segments, crashData)
    currentDensities = densities

    // Fit map
    const allCoords = segments.flatMap(s => s.coords.map(c => [c.lat, c.lon] as [number, number]))
    map.fitBounds(allCoords, { padding: [60, 60] })

    // Wait a tick for the map to finish panning before drawing
    setTimeout(() => {
      drawBars(densities)
      updateStats(densities)
      updateTitle(segments[0].name, densities)
    }, 400)

  } catch (err: any) {
    showError(err?.message ?? 'An unexpected error occurred.')
  } finally {
    setLoading(false)
  }
}

function updateStats(densities: SegmentDensity[]) {
  const totalCrashes = densities.reduce((s, d) => s + d.count, 0)
  const totalFatals = densities.reduce((s, d) => s + d.fatals, 0)
  const totalKm = densities.reduce((s, d) => s + d.seg.distance_m, 0) / 1000
  statsPill.textContent = `${totalCrashes} fatal crashes · ${totalFatals} fatalities · ${totalKm.toFixed(1)} km · FARS ${FARS_YEARS[0]}–${FARS_YEARS[FARS_YEARS.length - 1]}`
  statsPill.classList.add('visible')
}

function updateTitle(routeName: string, densities: SegmentDensity[]) {
  const years = `${FARS_YEARS[0]}–${FARS_YEARS[FARS_YEARS.length - 1]}`
  titleText.textContent = `${routeName} Collision Density, ${years}`
  const totalFatals = densities.reduce((s, d) => s + d.fatals, 0)
  titleSub.textContent = `${totalFatals} fatal crash${totalFatals !== 1 ? 'es' : ''} recorded along ${routeName}`
}

// ─── UI helpers ───────────────────────────────────────────────────────────────

function setLoading(v: boolean, msg = '') {
  loadingEl.classList.toggle('visible', v)
  if (msg) loadingMsg.textContent = msg
  searchBtn.disabled = v
}

function setError(msg: string) {
  errorEl.textContent = msg
  errorEl.classList.toggle('visible', !!msg)
}

function showError(msg: string) {
  setError(msg)
  setTimeout(() => setError(''), 6000)
}

// ─── Math ─────────────────────────────────────────────────────────────────────

function haversineMetres(a: LatLon, b: LatLon): number {
  const R = 6371000
  const φ1 = a.lat * Math.PI / 180, φ2 = b.lat * Math.PI / 180
  const Δφ = (b.lat - a.lat) * Math.PI / 180
  const Δλ = (b.lon - a.lon) * Math.PI / 180
  const s = Math.sin(Δφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2
  return R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s))
}

function haversinePolylineMetres(coords: LatLon[]): number {
  let d = 0
  for (let i = 0; i < coords.length - 1; i++) d += haversineMetres(coords[i], coords[i + 1])
  return d
}

// ─── Bootstrap ───────────────────────────────────────────────────────────────

async function init() {
  await loadLeaflet()
  initMap()
  initViz()
}

init()
