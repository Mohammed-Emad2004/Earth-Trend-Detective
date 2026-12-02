import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const root = new URL('../public/observations/modis-c61-v1/', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('manifest.json', root), 'utf8'))
assert.equal(manifest.format, 1)
assert.equal(manifest.id, 'hurghada-modis-c61')
assert.equal(manifest.missing, -32768)
assert(manifest.cells.length > 500)
assert.equal(new Set(manifest.cells.map(cell => cell[0])).size, manifest.cells.length)
for (const [id, lon, lat] of manifest.cells) {
  assert.match(id, /^h\d{2}v\d{2}:\d+:\d+$/)
  assert(lon >= 32.610305 && lon <= 33.977004 && lat >= 26.6875 && lat <= 27.554167)
}

const cadences = { terra_lst_day_c: 8, terra_lst_night_c: 8, terra_ndvi: 16, terra_evi: 16 }
assert.deepEqual(Object.keys(manifest.layers).sort(), Object.keys(cadences).sort())
for (const [id, cadence] of Object.entries(cadences)) {
  const layer = manifest.layers[id]
  const data = readFileSync(new URL(layer.file, root))
  assert.equal(layer.file, `${id}.bin`)
  assert.equal(layer.dates.length, 22 * 368 / cadence)
  assert.equal(layer.dates[0], '2003-01-01')
  assert.equal(layer.dates.at(-1), cadence === 8 ? '2024-12-26' : '2024-12-18')
  assert(layer.dates.every((date, index) => index === 0 || date > layer.dates[index - 1]))
  assert.equal(data.length, 2 * layer.dates.length * manifest.cells.length)
  assert.equal(createHash('sha256').update(data).digest('hex'), layer.sha256)
  let count = 0
  let sum = 0
  const years = new Set()
  for (let pos = 0; pos < data.length; pos += 2) {
    const raw = data.readInt16LE(pos)
    if (raw === manifest.missing) continue
    const value = raw * layer.scale
    assert(cadence === 8 ? value >= -100 && value <= 100 : value >= -0.2 && value <= 1)
    years.add(layer.dates[Math.floor(pos / 2 / manifest.cells.length)].slice(0, 4))
    sum += raw
    count++
  }
  assert.equal(years.size, 22)
  assert.equal(count, layer.present)
  assert(count > 10_000)
  assert(Math.abs(layer.mean - (sum / count) * layer.scale) < 1e-7)
  console.log(`${id}: ${count.toLocaleString()} accepted measurements across ${years.size} years`)
}
