import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const pipelineDir = resolve(scriptDir, '../pipeline')
const unittestArgs = ['-m', 'unittest', 'discover', '-s', 'tests', '-v']
const refreshArgs = ['scripts/refresh_bundled_snapshot.py']

function verifyPilotDeploymentEnvironment() {
  const buildMode = String(process.env.VITE_BUILD_MODE || '').trim().toLowerCase()
  if (buildMode !== 'pilot') return

  const missing = []
  const apiBaseUrl = String(process.env.VITE_API_BASE_URL || '').trim().replace(/\/+$/, '')
  if (apiBaseUrl !== '/api') missing.push('VITE_API_BASE_URL=/api')
  if (String(process.env.PILOT_PRIVATE_ACCOUNTS_ENABLED || '').trim() !== '1') {
    missing.push('PILOT_PRIVATE_ACCOUNTS_ENABLED=1')
  }
  if (!String(process.env.DATABASE_URL || process.env.POSTGRES_URL || '').trim()) {
    missing.push('DATABASE_URL_OR_POSTGRES_URL')
  }
  const inviteCodes = String(process.env.PILOT_INVITE_CODES || '')
    .split(/[\n,;]+/)
    .map((value) => value.trim())
    .filter(Boolean)
  if (!inviteCodes.some((value) => value.length >= 24)) {
    missing.push('PILOT_INVITE_CODES')
  }

  if (missing.length > 0) {
    throw new Error(`PILOT_DEPLOYMENT_ENV_INCOMPLETE:${missing.join(',')}`)
  }
  console.log('Pilot deployment environment contract: PASS')
}

function verifyPreviewSmokeSyntax() {
  const scriptPath = resolve(scriptDir, 'pilot-preview-smoke.mjs')
  const result = spawnSync(process.execPath, ['--check', scriptPath], {
    stdio: 'inherit',
    env: process.env,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`PILOT_PREVIEW_SMOKE_SYNTAX_FAILED:exit_${result.status}`)
  }
  console.log('Pilot Preview smoke syntax: PASS')
}

async function verifyAiBoundaryWithoutDatabaseSideEffects() {
  // check-ai-boundary.mjs validates provider retry/rate-limit behavior using a
  // global fetch stub. A configured Neon/Postgres environment enables the
  // optional durable shared-public cache first; its database transport then
  // consumes the same fetch stub and makes provider-attempt assertions depend
  // on the build environment. The durable-cache path has its own contract
  // tests, so isolate this provider-boundary check from database configuration.
  const savedDatabaseUrl = process.env.DATABASE_URL
  const savedPostgresUrl = process.env.POSTGRES_URL
  process.env.DATABASE_URL = ''
  process.env.POSTGRES_URL = ''
  try {
    await import('./check-ai-boundary.mjs')
  } finally {
    if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = savedDatabaseUrl
    if (savedPostgresUrl === undefined) delete process.env.POSTGRES_URL
    else process.env.POSTGRES_URL = savedPostgresUrl
  }
}

verifyPilotDeploymentEnvironment()
verifyPreviewSmokeSyntax()

const candidates = []
if (process.env.PYTHON) candidates.push([process.env.PYTHON, []])
candidates.push(
  ['python3', []],
  ['python', []],
  ['py', ['-3']],
)

let pythonRan = false
for (const [command, prefixArgs] of candidates) {
  const refresh = spawnSync(command, [...prefixArgs, ...refreshArgs], {
    cwd: pipelineDir,
    stdio: 'inherit',
    env: process.env,
  })
  if (refresh.error?.code === 'ENOENT') continue
  if (refresh.error) throw refresh.error
  pythonRan = true
  if (refresh.status !== 0) {
    throw new Error(`BUNDLED_SNAPSHOT_REFRESH_FAILED:${command}:exit_${refresh.status}`)
  }

  const result = spawnSync(command, [...prefixArgs, ...unittestArgs], {
    cwd: pipelineDir,
    stdio: 'inherit',
    env: process.env,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`PIPELINE_UNITTEST_FAILED:${command}:exit_${result.status}`)
  }
  break
}

if (!pythonRan) {
  throw new Error('PYTHON_RUNTIME_NOT_FOUND_FOR_PIPELINE_TESTS')
}

// Frontend service-contract tests (vitest). Environments installed with
// --omit=dev skip loudly; the full CI path (npm ci + npm run build) gates on
// these, which pin API/static/verified-pool mapping parity for snapshot fields.
const webRootDir = resolve(scriptDir, '..')
const vitestShim = join(
  webRootDir,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'vitest.cmd' : 'vitest',
)
if (existsSync(vitestShim)) {
  const frontendTests = spawnSync(vitestShim, ['run'], {
    cwd: webRootDir,
    stdio: 'inherit',
    env: process.env,
    shell: process.platform === 'win32',
  })
  if (frontendTests.error) throw frontendTests.error
  if (frontendTests.status !== 0) {
    throw new Error(`FRONTEND_TESTS_FAILED:exit_${frontendTests.status}`)
  }
  console.log('Frontend service-contract tests: PASS')
} else {
  console.log('Frontend service-contract tests: SKIP (dev dependencies not installed)')
}

// ESLint gate over src/api/scripts (recommended rule sets; see
// eslint.config.js). Same guarded pattern as vitest above: production-only
// installs skip loudly, full CI (npm ci + build) fails on lint errors.
const eslintShim = join(
  webRootDir,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'eslint.cmd' : 'eslint',
)
if (existsSync(eslintShim)) {
  const lint = spawnSync(eslintShim, ['src', 'api', 'scripts'], {
    cwd: webRootDir,
    stdio: 'inherit',
    env: process.env,
    shell: process.platform === 'win32',
  })
  if (lint.error) throw lint.error
  if (lint.status !== 0) {
    throw new Error(`ESLINT_FAILED:exit_${lint.status}`)
  }
  console.log('ESLint (recommended sets): PASS')
} else {
  console.log('ESLint: SKIP (dev dependencies not installed)')
}

await import('./check-serverless-entrypoints.mjs')
await import('./check-verified-snapshot.mjs')
await import('./check-medical-channel-scope.mjs')
await import('./check-private-profile-matching.mjs')
await import('./check-ai-decision-contract.mjs')
await import('./check-ai-provider-hedge.mjs')
await import('./check-snapshot-memo-and-prewarm.mjs')
await import('./check-api-request-budget.mjs')
await import('./check-snapshot-client-dedupe.mjs')
await import('./check-shared-rate-limit.mjs')
await import('./check-relative-window-boundary.mjs')
await import('./check-runtime-opportunity-time.mjs')
await import('./check-legal-windows.mjs')
await import('./check-device-family-parity.mjs')
await import('./check-mobile-first-ui.mjs')
await import('./check-pre-market-signal-ui.mjs')
await import('./check-procurement-intent-followup-summary.mjs')
await import('./check-phone-dialing.mjs')
await import('./check-trial-outreach-parity.mjs')
await import('./check-radar-account-isolation.mjs')
await import('./check-continuation-account-isolation.mjs')
await import('./check-account-session-isolation.mjs')
await import('./check-account-local-scope.mjs')
await import('./check-local-profile-migration-safety.mjs')
await import('./check-runtime-status.mjs')
await import('./check-collector-audit.mjs')
await verifyAiBoundaryWithoutDatabaseSideEffects()
await import('./check-source-quality-boundary.mjs')
console.log('Prebuild verification: PASS')