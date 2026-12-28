const assert = require('node:assert/strict')
const { test, describe } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')

/**
 * Unit tests for MMM-RAIN-MAP configuration defaults and validation
 *
 * Tests verify the default configuration values match expectations
 * and are set to reasonable values to avoid API rate limiting.
 *
 * The runtime module and these tests share config.schema.json as the
 * source of truth, avoiding execution of the compiled Leaflet bundle.
 */

const schemaPath = path.join(__dirname, '../../config.schema.json')
const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'))
const defaults = Object.fromEntries(
  Object.entries(schema.properties)
    .filter(([, property]) => Object.hasOwn(property, 'default'))
    .map(([key, property]) => [key, property.default])
)

describe('MMM-RAIN-MAP Configuration', () => {
  describe('Default Values', () => {
    test('defaults were extracted from the schema', () => {
      assert.ok(defaults, 'Defaults should be extracted')
      assert.ok(Object.keys(defaults).length > 0, 'Defaults should have values')
    })

    test('frontend consumes schema defaults without a duplicate object', () => {
      const frontend = fs.readFileSync(path.join(__dirname, '../../src/frontend/Frontend.ts'), 'utf8')
      assert.match(frontend, /import configSchema from '\.\.\/\.\.\/config\.schema\.json'/u)
      assert.doesNotMatch(frontend, /defaults:\s*\{\s*provider:/u)
    })

    test('animationSpeedMs is set to 800 (optimized for API load)', () => {
      assert.equal(defaults.animationSpeedMs, 800)
    })

    test('provider defaults to RainViewer', () => {
      assert.equal(defaults.provider, 'rainviewer')
    })

    test('defaultZoomLevel is set to 6 (optimized for API load)', () => {
      assert.equal(defaults.defaultZoomLevel, 6)
    })

    test('maxHistoryFrames is set to 6 (optimized for API load)', () => {
      assert.equal(defaults.maxHistoryFrames, 6)
    })

    test('maxForecastFrames is set to 0 (forecast unavailable in free API)', () => {
      assert.equal(defaults.maxForecastFrames, 0)
    })

    test('radarOpacity defaults to fully opaque', () => {
      assert.equal(defaults.radarOpacity, 1)
    })

    test('updateIntervalInSeconds is set to 600 (aligned with API)', () => {
      assert.equal(defaults.updateIntervalInSeconds, 600)
    })
  })

  describe('API Rate Limiting Prevention', () => {
    test('total frames (history + forecast) does not exceed 12', () => {
      const totalFrames = defaults.maxHistoryFrames + defaults.maxForecastFrames
      assert.ok(totalFrames <= 12, `Total frames (${totalFrames}) should not exceed 12 to reduce API load`)
    })

    test('animationSpeedMs is at least 500ms', () => {
      assert.ok(defaults.animationSpeedMs >= 500, 'Animation should be at least 500ms to reduce tile requests')
    })

    test('defaultZoomLevel is reasonable (4-7, limited by RainViewer API)', () => {
      const zoom = defaults.defaultZoomLevel
      assert.ok(
        zoom >= 4 && zoom <= 7,
        `Zoom level ${zoom} should be between 4-7 (RainViewer radar tiles do not support zoom > 7)`
      )
    })

    test('updateIntervalInSeconds is at least 5 minutes', () => {
      assert.ok(defaults.updateIntervalInSeconds >= 300, 'Update interval should be at least 5 minutes (300s)')
    })
  })
})
