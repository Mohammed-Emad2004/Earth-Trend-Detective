// Access is guarded so read-only client tests can run directly in Node as well as Vite.
const env = import.meta.env ?? {} as Partial<ImportMetaEnv>
const standalone = env.VITE_STANDALONE === 'true'
export const config = {
  demoMode: env.VITE_DEMO_MODE === 'true',
  apiBaseUrl: env.VITE_API_BASE_URL?.trim() || 'http://127.0.0.1:8000',
  managedApi: env.VITE_GITHUB_PAGES === 'true',
  standalone,
  archiveBase: `${env.BASE_URL ?? '/'}observations/modis-c61-v1/`,
  persistenceKey: standalone ? 'earthtrend-archive.v1' : 'earthtrend-live.v1',
} as const

// These are actual service stages; no simulated progress or unsupported statistics.
export const RUN_STEPS = [
  { label: 'Loading observed data', detail: 'Reading the selected dataset and historical interval.' },
  { label: 'Aggregating observations', detail: 'Computing monthly values and source cell coverage.' },
  { label: 'Preparing descriptive results', detail: 'Rendering the returned monthly values and exploratory OLS statistics.' },
] as const
export const RUN_STEP_LABELS = RUN_STEPS.map((step) => step.label)
