import type { AggregateSummary, MonthlyPoint } from '../../types/environment.ts'

const DAY_MS = 86_400_000
const YEAR_DAYS = 365.2425
export const ARCHIVE_ALPHA = 0.05

function mean(values: number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

export function summarizeMonths(points: MonthlyPoint[]): AggregateSummary {
  const observed = points.filter(point => point.value !== null)
  return {
    observation_count: observed.length,
    total_slots: points.length,
    missing_data_ratio: points.length ? (points.length - observed.length) / points.length : null,
    start_date: observed[0]?.date ?? null,
    end_date: observed.at(-1)?.date ?? null,
    mean: observed.length ? mean(observed.map(point => point.value!)) : null,
  }
}

// Lanczos log-gamma and a modified Lentz continued fraction for the beta CDF.
const lanczos = [676.5203681218851, -1259.1392167224028, 771.3234287776531,
  -176.6150291621406, 12.507343278686905, -0.13857109526572012, 0.000009984369578019572, 0.00000015056327351493116]

function logGamma(value: number) {
  const z = value - 1
  const sum = lanczos.reduce((acc, coefficient, index) => acc + coefficient / (z + index + 1), 0.9999999999998099)
  const t = z + 7.5
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(sum)
}

function betaFraction(a: number, b: number, x: number) {
  const nonzero = (value: number) => Math.abs(value) < 1e-30 ? (value < 0 ? -1e-30 : 1e-30) : value
  let c = 1
  let d = 1 / nonzero(1 - (a + b) * x / (a + 1))
  let result = d
  for (let m = 1; m <= 200; m++) {
    let term = m * (b - m) * x / ((a + 2 * m - 1) * (a + 2 * m))
    d = 1 / nonzero(1 + term * d)
    c = nonzero(1 + term / c)
    result *= d * c
    term = -(a + m) * (a + b + m) * x / ((a + 2 * m) * (a + 2 * m + 1))
    d = 1 / nonzero(1 + term * d)
    c = nonzero(1 + term / c)
    const factor = d * c
    result *= factor
    if (Math.abs(factor - 1) < 1e-13) break
  }
  return result
}

function studentTwoTailed(t: number, df: number) {
  const x = df / (df + t ** 2)
  if (x <= 0 || x >= 1) return x <= 0 ? 0 : 1
  const a = df / 2
  const b = 0.5
  const weight = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log1p(-x))
  const result = x < (a + 1) / (a + b + 2) ? weight * betaFraction(a, b, x) / a
    : 1 - weight * betaFraction(b, a, 1 - x) / b
  return Math.min(1, Math.max(0, result))
}

export function fitMonthlyTrend(points: MonthlyPoint[]) {
  const observed = points.filter(point => point.value !== null)
  const n = observed.length
  if (n < 3) return null
  const origin = Date.parse(observed[0].date)
  const xs = observed.map(point => (Date.parse(point.date) - origin) / (DAY_MS * YEAR_DAYS))
  const ys = observed.map(point => point.value!)
  const xMean = mean(xs)
  const yMean = mean(ys)
  const sxx = xs.reduce((sum, x) => sum + (x - xMean) ** 2, 0)
  if (sxx <= 0) return null
  const slope = xs.reduce((sum, x, i) => sum + (x - xMean) * (ys[i] - yMean), 0) / sxx
  const residual = xs.reduce((sum, x, i) => sum + (ys[i] - yMean - slope * (x - xMean)) ** 2, 0)
  const df = n - 2
  const error = Math.sqrt(residual / (df * sxx))
  if (error === 0) return { slope, pValue: slope === 0 ? 1 : 0, interval: [slope, slope] as [number, number] }
  let low = 0
  let high = 16 // The two-tailed 5% critical value is <= 12.707 for df >= 1.
  for (let i = 0; i < 50; i++) {
    const mid = (low + high) / 2
    if (studentTwoTailed(mid, df) > ARCHIVE_ALPHA) low = mid
    else high = mid
  }
  const margin = ((low + high) / 2) * error
  return { slope, pValue: studentTwoTailed(slope / error, df), interval: [slope - margin, slope + margin] as [number, number] }
}
