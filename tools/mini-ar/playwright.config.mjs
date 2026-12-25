import { defineConfig } from '@playwright/test'
import { chromeOptions } from './tests/browser.mjs'

export default defineConfig({
  testDir: './tests',
  testMatch: '*.spec.mjs',
  workers: 1,
  timeout: 150000,
  expect: { timeout: 35000 },
  use: {
    viewport: { width: 390, height: 800 },
    deviceScaleFactor: 1,
    launchOptions: chromeOptions,
    hasTouch: true,
    screenshot: 'only-on-failure',
  },
})
