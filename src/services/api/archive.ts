import { z } from 'zod'
import { config } from '../../config.ts'
import type { ApiDataset, ApiRegion, Cell, Indicator, MonthlyPoint, Observation, VersionStatus } from '../../types/environment.ts'
import { ARCHIVE_ALPHA, fitMonthlyTrend, summarizeMonths } from './archiveStatistics.ts'
import { ApiError } from './client.ts'

const indicatorCatalog: Indicator[] = [
  { id: 'terra_lst_day_c', name: 'Terra daytime land surface temperature', unit: 'degC', data_source: 'terra',
    temporal_support: '8_day_composite', description: 'MOD11A2.061 daytime LST, quality-screened and converted to °C.' },
  { id: 'terra_lst_night_c', name: 'Terra nighttime land surface temperature', unit: 'degC', data_source: 'terra',
    temporal_support: '8_day_composite', description: 'MOD11A2.061 nighttime LST, quality-screened and converted to °C.' },
  { id: 'terra_ndvi', name: 'Terra vegetation index (NDVI)', unit: 'NDVI', data_source: 'terra',
    temporal_support: '16_day_composite', description: 'MOD13A1.061 NDVI averaged across accepted 500 m subpixels.' },
  { id: 'terra_evi', name: 'Terra enhanced vegetation index (EVI)', unit: 'EVI', data_source: 'terra',
    temporal_support: '16_day_composite', description: 'MOD13A1.061 EVI averaged across accepted 500 m subpixels.' },
]

const isoDate = /^\d{4}-\d{2}-\d{2}$/
const layerSchema = z.object({ file: z.string().regex(/^[a-z0-9_]+\.bin$/), dates: z.array(z.string().regex(isoDate)).min(1),
  scale: z.number().positive(), present: z.number().int().positive(), mean: z.number() })
const manifestSchema = z.object({ format: z.literal(1), id: z.string(), version: z.number().int().positive(), missing: z.literal(-32768),
  cells: z.array(z.tuple([z.string(), z.number().min(-180).max(180), z.number().min(-90).max(90)])).min(1),
  layers: z.record(z.string(), layerSchema) })
type LayerDescriptor = z.infer<typeof layerSchema>
type Archive = Awaited<ReturnType<typeof readManifest>>
type Layer = Awaited<ReturnType<typeof readLayer>>
type Signal = AbortSignal | null | undefined
const regionId = 'hurghada-study-area'
let manifestPromise: Promise<Archive> | undefined
const cachedLayers = new Map<string, Promise<Layer>>()

function fail(message: string, status = 422, code = 'invalid_archive_query'): never {
  throw new ApiError({ status, code, message })
}

async function asset(file: string) {
  try {
    const response = await fetch(`${config.archiveBase}${file}`, { signal: AbortSignal.timeout(30_000) })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response
  } catch {
    return fail('Could not load the published MODIS archive. Try reloading this page.', 503, 'archive_unavailable')
  }
}

async function readManifest() {
  const parsed = manifestSchema.safeParse(await (await asset('manifest.json')).json())
  if (!parsed.success) return fail('The published archive catalog is invalid.', 503, 'archive_unavailable')
  const manifest = parsed.data
  const dates = [...new Set(Object.values(manifest.layers).flatMap(layer => layer.dates))].sort()
  const cells = manifest.cells.map(([grid_id, longitude, latitude], index): Cell => ({
    id: index + 1, grid_id, longitude, latitude, region_id: regionId,
  }))
  const bounds = cells.reduce((area, cell) => ({ west: Math.min(area.west, cell.longitude), east: Math.max(area.east, cell.longitude),
    south: Math.min(area.south, cell.latitude), north: Math.max(area.north, cell.latitude) }),
  { west: 180, east: -180, south: 90, north: -90 })
  const region: ApiRegion = { id: regionId, name: 'Hurghada and the Red Sea coast', country: 'Egypt',
    description: 'Quality-screened Terra MODIS sampling grid around Hurghada.', bounds,
    centroid: [(bounds.south + bounds.north) / 2, (bounds.west + bounds.east) / 2],
    boundary: null, boundaryKind: 'source_centroid_bounding_box', availability: 'available' }
  const indicators = indicatorCatalog.filter(indicator => manifest.layers[indicator.id])
  if (!dates.length || indicators.length !== indicatorCatalog.length) return fail('The published archive is incomplete.', 503)
  const dataset: ApiDataset = {
    id: manifest.id, name: 'Hurghada Terra MODIS archive (2003–2024)', shortName: 'Terra MODIS C6.1',
    provider: 'NASA LP DAAC, via Microsoft Planetary Computer', version: 'modis-c61-v1',
    datasetVersionId: manifest.version, importComplete: true, dataVerified: true,
    spatialResolution: 'Native 1 km source cells sampled approximately every 3.7 km',
    temporalResolution: '8-day LST and 16-day vegetation composites',
    availableBands: indicators.map(indicator => indicator.id),
    studyPeriod: { start: dates[0], end: dates.at(-1)! },
    documentationUrl: 'https://github.com/Mohammed-Emad2004/Earth-Trend-Detective/blob/main/docs/PAGES_ARCHIVE.md',
    notes: ['A new, separately sourced Terra MODIS collection 6.1 archive.', 'Only QA-accepted source values enter the analysis.'],
    availability: 'available',
  }
  return { ...manifest, dates, cells, indicators, region, dataset }
}

async function readLayer(layer: LayerDescriptor, cellCount: number) {
  const buffer = await (await asset(layer.file)).arrayBuffer()
  if (buffer.byteLength !== layer.dates.length * cellCount * 2) return fail('An archive layer is incomplete.', 503)
  const data = new DataView(buffer)
  const dateIndex = new Map(layer.dates.map((date, index) => [date, index]))
  return { ...layer, dateIndex, value: (date: number, cell: number) => data.getInt16((date * cellCount + cell) * 2, true) }
}

function loadLayer(archive: Archive, indicator: string) {
  const descriptor = archive.layers[indicator]
  if (!descriptor) return fail('Choose one of the published MODIS indicators.')
  let loading = cachedLayers.get(indicator)
  if (!loading) {
    loading = readLayer(descriptor, archive.cells.length).catch(error => {
      cachedLayers.delete(indicator)
      throw error
    })
    cachedLayers.set(indicator, loading)
  }
  return loading
}

function version(archive: Archive): VersionStatus {
  return { dataset_version_id: archive.version, import_complete: true, data_verified: true, warning: null }
}

function datesFrom(params: URLSearchParams, archive: Archive, startKey = 'start_date', endKey = 'end_date') {
  const start = params.get(startKey) ?? archive.dates[0]
  const end = params.get(endKey) ?? archive.dates.at(-1)!
  const validDate = (date: string) => isoDate.test(date) && !Number.isNaN(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date
  if (!validDate(start) || !validDate(end) || start > end) return fail('Enter a valid chronological range of calendar dates.')
  return { start, end }
}

function cellIndices(archive: Archive, params: URLSearchParams) {
  const cell = params.get('cell_id')
  const west = Number(params.get('west') ?? -180)
  const east = Number(params.get('east') ?? 180)
  const south = Number(params.get('south') ?? -90)
  const north = Number(params.get('north') ?? 90)
  if (![west, east, south, north].every(Number.isFinite) || west > east || south > north) return fail('Select a valid map extent.')
  if (cell !== null && !archive.cells.some(item => item.id === Number(cell))) return fail('The requested source cell is unavailable.', 404)
  return archive.cells.filter(item => (cell === null || item.id === Number(cell))
    && item.longitude >= west && item.longitude <= east && item.latitude >= south && item.latitude <= north).map(item => item.id - 1)
}

function paging(params: URLSearchParams, defaultSize: number) {
  const page = Number(params.get('page') ?? 1)
  const page_size = Number(params.get('page_size') ?? defaultSize)
  if (!Number.isSafeInteger(page) || !Number.isSafeInteger(page_size) || page < 1 || page_size < 1 || page_size > 500) {
    return fail('Select a valid page and a page size between 1 and 500.')
  }
  return { page, page_size, offset: (page - 1) * page_size }
}

function monthlySeries(archive: Archive, layer: Layer, indices: number[], start: string, end: string): MonthlyPoint[] {
  const first = new Date(`${start.slice(0, 7)}-01T00:00:00Z`)
  const last = `${end.slice(0, 7)}-01`
  const series: MonthlyPoint[] = []
  if (end < archive.dates[0] || start > archive.dates.at(-1)!) return series
  const dates = new Map<string, number[]>()
  for (const [i, date] of layer.dates.entries()) {
    if (date < start || date > end) continue
    const month = `${date.slice(0, 7)}-01`
    const slots = dates.get(month) ?? []
    slots.push(i)
    dates.set(month, slots)
  }
  for (let month = first.toISOString().slice(0, 10); month <= last; month = first.toISOString().slice(0, 10)) {
    const slots = dates.get(month) ?? []
    let matched = 0
    let sourceRows = 0
    let sum = 0
    for (const index of indices) {
      let cellSum = 0
      let cellCount = 0
      for (const day of slots) {
        const value = layer.value(day, index)
        if (value === archive.missing) continue
        cellSum += value
        cellCount++
      }
      if (!cellCount) continue
      sum += cellSum / cellCount
      matched++
      sourceRows += cellCount
    }
    series.push({ date: month, value: matched ? sum * layer.scale / matched : null,
      observed_cells: matched, contributing_cells: matched, source_rows: sourceRows })
    first.setUTCMonth(first.getUTCMonth() + 1)
    if (series.length >= 1200) return fail('Choose a date range shorter than 100 years.')
  }
  return series
}

async function observations(archive: Archive, params: URLSearchParams, observationId?: number, signal?: Signal) {
  const { start, end } = datesFrom(params, archive)
  const { page, page_size, offset } = paging(params, 100)
  const indicatorId = params.get('indicator')
  const ids = indicatorId ? [indicatorId] : archive.indicators.map(indicator => indicator.id)
  const layers = await Promise.all(ids.map(id => loadLayer(archive, id)))
  signal?.throwIfAborted()
  const dates = indicatorId ? layers[0].dates : archive.dates
  const dateIndices = dates.filter(date => date >= start && date <= end)
  const selected = cellIndices(archive, params)
  const allDateIndex = new Map(archive.dates.map((date, index) => [date, index]))
  const observation = (date: string, cell: number): Observation => {
    const values: Observation['values'] = {}
    const quality: Observation['quality'] = {}
    for (const [i, layer] of layers.entries()) {
      const index = layer.dateIndex.get(date)
      const raw = index === undefined ? archive.missing : layer.value(index, cell)
      values[ids[i]] = raw === archive.missing ? null : raw * layer.scale
      quality[ids[i]] = raw === archive.missing ? null : 'MODIS QA accepted'
    }
    return { id: allDateIndex.get(date)! * archive.cells.length + cell + 1, cell_id: cell + 1,
      dataset_version_id: archive.version, date, values, quality }
  }
  if (observationId !== undefined) {
    const day = Math.floor((observationId - 1) / archive.cells.length)
    const cell = (observationId - 1) % archive.cells.length
    if (!Number.isSafeInteger(observationId) || observationId < 1 || !archive.dates[day]) return fail('Observation unavailable.', 404)
    return observation(archive.dates[day], cell)
  }
  if (params.get('data_source') && params.get('data_source') !== 'terra') {
    return { items: [], total: 0, page, page_size, availability: 'unavailable', dataset_version_id: archive.version }
  }
  const year = params.get('year')
  const month = params.get('month')
  const filteredDates = dateIndices.filter(date => (!year || Number(date.slice(0, 4)) === Number(year))
    && (!month || Number(date.slice(5, 7)) === Number(month)))
  if (params.get('order') === 'desc') { filteredDates.reverse(); selected.reverse() }
  const byCell = params.get('sort') === 'cell_id'
  const total = filteredDates.length * selected.length
  const items: Observation[] = []
  for (let i = offset; i < Math.min(offset + page_size, total); i++) {
    const date = byCell ? filteredDates[i % filteredDates.length] : filteredDates[Math.floor(i / selected.length)]
    const cell = byCell ? selected[Math.floor(i / filteredDates.length)] : selected[i % selected.length]
    items.push(observation(date, cell))
  }
  return { items, total, page, page_size, availability: total ? 'available' : 'unavailable', dataset_version_id: archive.version }
}

async function analysis(archive: Archive, path: string, params: URLSearchParams, signal?: Signal) {
  const indicator = archive.indicators.find(item => item.id === params.get('indicator'))
  if (!indicator) return fail('Choose one of the published MODIS indicators.')
  const layer = await loadLayer(archive, indicator.id)
  signal?.throwIfAborted()
  const indices = cellIndices(archive, params)
  const common = { ...version(archive), unit: indicator.unit, indicator: indicator.id,
    analysis_id: crypto.randomUUID(), percentage_change: null }
  if (path === '/analysis/compare') {
    const a = datesFrom(params, archive, 'period_a_start', 'period_a_end')
    const b = datesFrom(params, archive, 'period_b_start', 'period_b_end')
    if (a.start.slice(0, 7) <= b.end.slice(0, 7) && b.start.slice(0, 7) <= a.end.slice(0, 7)) return fail('Compare periods with no shared calendar months.')
    const period_a = summarizeMonths(monthlySeries(archive, layer, indices, a.start, a.end))
    const period_b = summarizeMonths(monthlySeries(archive, layer, indices, b.start, b.end))
    const change = period_a.mean === null || period_b.mean === null ? null : period_b.mean - period_a.mean
    return { ...common, availability: change === null ? 'unavailable' : 'available', period_a, period_b,
      absolute_change: change, p_value: null, significant: null, method: 'difference_of_observed_period_means',
      methodology: 'Each period is the mean of its observed equal-cell monthly means. Change is period B minus period A.',
      warnings: ['Seasonal and spatial coverage can differ between periods. The difference is descriptive.'] }
  }
  const { start, end } = datesFrom(params, archive)
  const series = monthlySeries(archive, layer, indices, start, end)
  const observed = series.filter(point => point.value !== null)
  const fit = fitMonthlyTrend(series)
  const warnings = ['This exploratory trend does not correct for seasonality or serial dependence.',
    'Changing spatial coverage can affect monthly means.']
  if (observed.length < 3) warnings.push('At least three observed months are required for trend inference.')
  return { ...common, ...summarizeMonths(series), availability: fit ? 'available' : observed.length ? 'insufficient_data' : 'unavailable',
    absolute_change: observed.length >= 2 ? observed.at(-1)!.value! - observed[0].value! : null,
    slope_per_year: fit?.slope ?? null, p_value: fit?.pValue ?? null, significant: fit ? fit.pValue < ARCHIVE_ALPHA : null,
    confidence_interval: fit?.interval ?? null, confidence_level: 1 - ARCHIVE_ALPHA, alpha: ARCHIVE_ALPHA,
    method: 'descriptive_ols_monthly', methodology: 'Average valid composites within each source cell and calendar month, then weight cells equally. Fit ordinary least squares by elapsed years with a Student-t interval on observed months.',
    warnings, series }
}

export async function archiveRequest(pathAndQuery: string, signal?: Signal): Promise<unknown> {
  signal?.throwIfAborted()
  manifestPromise ??= readManifest().catch(error => { manifestPromise = undefined; throw error })
  const archive = await manifestPromise
  signal?.throwIfAborted()
  const url = new URL(pathAndQuery, 'https://archive.invalid')
  const path = url.pathname.replace(/^\/api\/v1/, '')
  const params = url.searchParams
  const explicitRegion = params.get('region_id') ?? path.match(/^\/(?:regions|analysis\/trends)\/([^/]+)/)?.[1]
  if (explicitRegion && explicitRegion !== regionId) return fail('That region is not available in the Hurghada archive.', 404)
  if (params.has('dataset_version_id') && Number(params.get('dataset_version_id')) !== archive.version) {
    return fail('This request refers to a different dataset version. Select the published MODIS archive.', 404)
  }
  const layers = Object.entries(archive.layers)
  switch (path) {
    case '/regions': return [archive.region]
    case `/regions/${regionId}`: return archive.region
    case `/regions/${regionId}/cells`: {
      const { page, page_size, offset } = paging(params, 500)
      return { items: archive.cells.slice(offset, offset + page_size), total: archive.cells.length, page, page_size }
    }
    case '/datasets': return [archive.dataset]
    case '/indicators': return archive.indicators
    case '/variables': return archive.indicators.map(item => ({ id: item.id, name: item.name, shortName: item.name,
      unit: item.unit, datasetId: archive.id, observationWindow: item.id.includes('night') ? 'nighttime' : 'daytime',
      description: item.description, scaleFactor: archive.layers[item.id].scale, nativeUnit: item.unit, temporalSupport: item.temporal_support }))
    case '/health/readiness': return { status: 'ready', checks: { published_archive: true }, dataset_version_id: archive.version }
    case '/dashboard/summary': return { ...version(archive), observation_rows: layers.reduce((sum, [, layer]) => sum + layer.present, 0),
      spatial_cells: archive.cells.length, start_date: archive.dates[0], end_date: archive.dates.at(-1), availability: 'available',
      air_temperature: 'unavailable', tourism: 'unavailable', predictions: 'unavailable' }
    case '/dashboard/environmental-overview': return { ...version(archive), methodology: 'Arithmetic mean of accepted source cell-composite measurements for each indicator.',
      items: layers.map(([indicator, layer]) => ({ indicator, mean_attached_source_value: layer.mean, availability: 'available' })) }
    case '/dashboard/data-coverage': return { ...version(archive),
      denominator: 'Each indicator counts the sampled source cells multiplied by its scheduled composites.',
      source_rows: layers.reduce((sum, [, layer]) => sum + layer.dates.length * archive.cells.length, 0),
      items: layers.map(([indicator, layer]) => {
        const slots = layer.dates.length * archive.cells.length
        return { indicator, present_rows: layer.present, missing_rows: slots - layer.present, present_ratio: layer.present / slots }
      }) }
    case '/observations': return observations(archive, params, undefined, signal)
    case '/analysis/trends':
    case `/analysis/trends/${regionId}`:
    case '/analysis/compare': return analysis(archive, path, params, signal)
    default:
      if (/^\/observations\/\d+$/.test(path)) return observations(archive, params, Number(path.split('/').at(-1)), signal)
      return fail('The requested archive route is unavailable.', 404)
  }
}
