import { defineConfig } from '@playwright/test'

const PORT = 4179
const preview = `pnpm preview --port ${PORT} --strictPort`

// On the build: only there are the Content-Security-Policy and localkeep's own page.
export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: process.env['CI'] ? 2 : 3,
  fullyParallel: true,
  use: { baseURL: `http://localhost:${PORT}/`, viewport: { width: 390, height: 844 } },
  webServer: {
    // CI has built it already.
    command: process.env['CI'] ? preview : `pnpm build && ${preview}`,
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: !process.env['CI'],
  },
})
