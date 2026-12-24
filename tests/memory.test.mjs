import test from 'node:test'
import assert from 'node:assert/strict'
import { budget, ceiling, fallbackBudget, GiB, limits } from '../src/memory.ts'
import { rewindSeconds } from '../src/shared.ts'

test('single shared ceiling, pressure thresholds, recovery margin and missing readings', () => {
  for (const capacity of [8, 16, 32, 64, 128].map((n) => n * GiB)) {
    const max = Math.floor(capacity / 10)
    const reserve = Math.min(max, 4 * GiB)
    const read = (free) => ({ capacity, availableCapacity: free })
    assert.equal(ceiling(read(capacity)), max)
    assert.equal(budget(read(reserve), max, 0), max)
    const half = budget(read(reserve - 1), max, 0)
    assert.equal(half, Math.floor(max / 2))
    assert.equal(budget(read(reserve / 2 - 1), half, 0), Math.floor(max / 4))
    assert.equal(budget(read(reserve * 1.1), half, half), half)
    assert.equal(budget(read(capacity / 2), half, half), max)
  }
  assert.equal(budget(undefined, GiB, 0), fallbackBudget)
  assert.equal(budget(undefined, 12, 0), 12)
  assert.equal(ceiling(undefined), fallbackBudget)
  assert.equal(rewindSeconds(Infinity), 90)
  assert.equal(rewindSeconds(100000), 3600)
  assert.equal(rewindSeconds(0), 5)
})
test('share space across streams, prioritize active edits and lend spare capacity', () => {
  const full = { bytes: 800, editing: false },
    small = { bytes: 20, editing: false }
  assert.deepEqual(limits(800, [full, full]), [400, 400])
  assert.deepEqual(limits(800, [{ ...full, editing: true }, full]), [600, 200])
  assert.deepEqual(limits(800, [full]), [800])
  const nearLimit = limits(800, [small, { bytes: 399, editing: false }])
  assert(nearLimit[1] > 400, 'busy stream borrows before its next append hits the cap')
  const shared = limits(800, [small, full])
  assert(shared[0] > 20 && shared[1] > 700)
  for (let n = 1; n <= 40; n++) {
    const streams = Array.from({ length: n }, (_, i) => ({ bytes: (i * 781) % 540, editing: i % 4 === 0 }))
    for (const cap of [0, 17, 420, 1790, 9000000]) {
      const result = limits(cap, streams)
      assert.equal(result.length, n)
      assert(result.every((x) => x >= 0 && Number.isInteger(x)))
      assert(result.reduce((a, b) => a + b, 0) <= cap)
    }
  }
})
