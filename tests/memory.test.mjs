import test from 'node:test'
import assert from 'node:assert/strict'
import {
  estimatedBytes,
  exceedsRamThreshold,
  formatSystemRam,
  GiB,
  largeWindowSeconds,
  ramSharePercent,
} from '../src/memory.ts'
import { bufferSpanLabel, defaults, rewindSeconds, seekStep, seekSteps, stepLabel } from '../src/shared.ts'

test('RAM warning threshold triggers at 1+ hour only when exceeding 10% of system RAM or RAM is unknown', () => {
  assert.equal(largeWindowSeconds, 3600)
  assert.equal(estimatedBytes(3600, 6000), 2_700_000_000)
  assert.equal(estimatedBytes(7200, 6000), 5_400_000_000)

  const ram16 = { capacity: 16 * GiB, availableCapacity: 8 * GiB }
  const ram32 = { capacity: 32 * GiB, availableCapacity: 16 * GiB }
  const ram64 = { capacity: 64 * GiB, availableCapacity: 32 * GiB }

  // Under 1 hour never warns, even on small RAM
  assert.equal(exceedsRamThreshold(1800, 6000, { capacity: 4 * GiB, availableCapacity: 2 * GiB }), false)
  assert.equal(exceedsRamThreshold(3599, 6000, undefined), false)

  // 1 hour at 6000 Kbps (~2.70 GB)
  assert.equal(exceedsRamThreshold(3600, 6000, ram16), true)
  assert.equal(exceedsRamThreshold(3600, 6000, ram32), false)
  assert.equal(exceedsRamThreshold(3600, 6000, ram64), false)

  // 2 hours at 6000 Kbps (~5.40 GB)
  assert.equal(exceedsRamThreshold(7200, 6000, ram32), true)
  assert.equal(exceedsRamThreshold(7200, 6000, ram64), false)
  // 2 hours at 8500 Kbps (~7.65 GB > 10% of 64 GiB)
  assert.equal(exceedsRamThreshold(7200, 8500, ram64), true)

  // Firefox / unknown RAM always warns at 1+ hour
  assert.equal(exceedsRamThreshold(3600, 6000, undefined), true)
  assert.equal(exceedsRamThreshold(7200, 6000, undefined), true)

  assert.equal(ramSharePercent(3600, 6000, 16 * GiB), 16)
  assert.equal(formatSystemRam(16 * GiB), '16 GB')
  assert.equal(formatSystemRam(64 * GiB), '64 GB')
})

test('default keybindings and rewind window bounds', () => {
  assert.equal(defaults.keys.back, 'Shift+J')
  assert.equal(defaults.keys.forward, 'Shift+L')
  assert.equal(defaults.keys.live, 'Shift+End')
  assert.equal(defaults.keys.clip, 'Shift+C')
  assert.equal(defaults.keys.saveAll, 'Shift+S')
  assert.equal(rewindSeconds(Infinity), 120)
  assert.equal(rewindSeconds(100000), 7200)
  assert.equal(rewindSeconds(0), 5)
  assert.deepEqual([...seekSteps], [5, 10, 15, 30, 60, 120, 180, 300, 600, 1200, 1800])
  assert.deepEqual(
    seekSteps.map(stepLabel),
    ['5 sec', '10 sec', '15 sec', '30 sec', '1 min', '2 min', '3 min', '5 min', '10 min', '20 min', '30 min'],
  )
  assert.equal(seekStep(5), 5)
  assert.equal(seekStep(1800), 1800)
  assert.equal(seekStep(2), 5)
  assert.equal(seekStep(20), 15)
  assert.equal(seekStep(NaN), 5)
  assert.equal(bufferSpanLabel(0.4), '1s')
  assert.equal(bufferSpanLabel(5), '5s')
  assert.equal(bufferSpanLabel(45), '45s')
  assert.equal(bufferSpanLabel(60), '1m')
  assert.equal(bufferSpanLabel(90), '1m 30s')
  assert.equal(bufferSpanLabel(120), '2m')
  assert.equal(bufferSpanLabel(3600), '1h')
  assert.equal(bufferSpanLabel(3665), '1h 1m 5s')
  assert.equal(bufferSpanLabel(7200), '2h')
})
