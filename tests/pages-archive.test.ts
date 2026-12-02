import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { config } from '../src/config.ts'
import { environmentApi } from '../src/services/api/environment.ts'
import { fitMonthlyTrend, summarizeMonths } from '../src/services/api/archiveStatistics.ts'

test('archive OLS matches the SciPy reference with a missing calendar slot', () => {
  const results = [1, 3, null, 2, 5, null, 6]
  const points = results.map((value, index) => ({ date: `2020-0${index + 1}-01`, value,
    observed_cells: value === null ? 0 : 1, contributing_cells: value === null ? 0 : 1, source_rows: value === null ? 0 : 1 }))
  const fit = fitMonthlyTrend(points)!
  assert(Math.abs(fit.slope - 9.217641868594962) < 1e-10)
  assert(Math.abs(fit.pValue - 0.04938786339705475) < 1e-10)
  assert(Math.abs(fit.interval[0] - 0.0463125474652486) < 1e-9)
  assert(Math.abs(fit.interval[1] - 18.388971189724675) < 1e-9)
  assert.equal(summarizeMonths(points).missing_data_ratio, 2 / 7)
  assert.equal(fitMonthlyTrend(points.slice(0, 3)), null)
})

test('production adapter analyzes real bundled observations without making API requests', async (t) => {
  const root = new URL('../public/observations/modis-c61-v1/', import.meta.url)
  const files = new Set<string>()
  t.mock.property(config, 'standalone', true)
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    assert(input.startsWith(config.archiveBase))
    const file = input.slice(config.archiveBase.length)
    files.add(file)
    return new Response(new Uint8Array(await readFile(new URL(file, root))))
  })
  const [[region], [dataset], indicators] = await Promise.all([
    environmentApi.getRegions(), environmentApi.getDatasets(), environmentApi.getIndicators(),
  ])
  const scope = { region_id: region.id, dataset_version_id: dataset.datasetVersionId! }
  assert.equal(indicators.length, 4)
  assert.equal(dataset.studyPeriod?.start, '2003-01-01')
  assert.equal(dataset.studyPeriod?.end, '2024-12-26')
  const grid = await environmentApi.getCells(region.id, { page: 1, page_size: 500 })
  assert.equal(grid.items.length, 500)
  assert(grid.total > 500)
  assert.deepEqual([...files], ['manifest.json'])

  const indicator = 'terra_lst_day_c'
  const snapshot = await environmentApi.getObservations({ ...scope, indicator, start_date: '2022-04-07',
    end_date: '2022-04-07', page_size: 500, sort: 'cell_id' })
  assert.equal(snapshot.total, grid.total)
  assert.deepEqual(snapshot.items.map(item => item.cell_id), grid.items.map(cell => cell.id))
  assert(snapshot.items.some(item => item.values[indicator] !== null))
  assert.equal((await environmentApi.getObservation(snapshot.items[5].id)).date, '2022-04-07')

  const trend = await environmentApi.getTrend({ ...scope, indicator, start_date: '2022-01-01', end_date: '2022-12-31' })
  assert.equal(trend.series.length, 12)
  assert.equal(trend.availability, 'available')
  assert(Number.isFinite(trend.slope_per_year))
  assert(trend.series.every(point => point.source_rows >= point.contributing_cells))
  const october = trend.series.find(point => point.date === '2022-10-01')!
  assert.equal(october.value, null)
  assert.equal(october.contributing_cells, 0)
  const empty = await environmentApi.getTrend({ ...scope, indicator, west: 0, east: 1, south: 0, north: 1,
    start_date: '2022-01-01', end_date: '2022-03-01' })
  assert.equal(empty.slope_per_year, null)
  assert(empty.series.every(point => point.value === null))
  const difference = await environmentApi.comparePeriods({ ...scope, indicator: 'terra_ndvi',
    period_a_start: '2003-01-01', period_a_end: '2003-12-31', period_b_start: '2024-01-01', period_b_end: '2024-12-26' })
  assert.equal(difference.availability, 'available')
  assert.equal(difference.absolute_change, difference.period_b.mean! - difference.period_a.mean!)
  assert.equal(difference.p_value, null)
})
