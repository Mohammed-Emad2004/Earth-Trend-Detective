import { setTimeout as delay } from 'node:timers/promises'

const configuredUrl = process.env.VITE_API_BASE_URL?.trim()

try {
  const api = new URL(configuredUrl ?? '')
  const pagesOrigin = new URL(process.env.PAGES_ORIGIN ?? '').origin
  const host = api.hostname.replace(/\.$/, '')
  if (api.protocol !== 'https:' || api.username || api.password || api.pathname !== '/' || api.search || api.hash) {
    throw new Error('VITE_API_BASE_URL must be a public HTTPS origin, with no credentials, path, query, or fragment.')
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.startsWith('127.') || host === '[::1]'
      || host === 'trycloudflare.com' || host.endsWith('.trycloudflare.com')) {
    throw new Error('VITE_API_BASE_URL must point to a hosted API with a permanent HTTPS address.')
  }

  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(new URL('/api/v1/health/readiness', api), {
        headers: { Accept: 'application/json', Origin: pagesOrigin },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) throw new Error(`Readiness returned HTTP ${response.status}.`)

      const allowedOrigin = response.headers.get('access-control-allow-origin')
      if (allowedOrigin !== pagesOrigin && allowedOrigin !== '*') {
        throw new Error(`Set the API's CORS_ORIGINS to allow ${pagesOrigin}.`)
      }

      const { status, checks, dataset_version_id: version } = await response.json()
      if (status !== 'ready' || checks?.database !== true || checks.schema_current !== true
          || checks.data_verified !== true || !Number.isSafeInteger(version) || version < 1) {
        throw new Error('The API must confirm a connected database, current schema, and a certified dataset.')
      }
      console.log(`Hosted API ready for ${pagesOrigin}. Certified dataset version: ${version}.`)
      break
    } catch (error) {
      if (attempt === 3) throw error
      await delay(3_000)
    }
  }
} catch (error) {
  console.error(`::error::Pages API check failed. ${configuredUrl ? error.message : 'Set the PRODUCTION_API_ORIGIN repository variable.'}`)
  process.exitCode = 1
}
