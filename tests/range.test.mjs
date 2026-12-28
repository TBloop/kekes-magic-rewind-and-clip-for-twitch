import test from 'node:test'
import assert from 'node:assert/strict'
import { adjust, selectAt, stamp, openView, timeOnView, pan, reveal, fraction } from '../src/range.ts'

test('Clip uses ~8s around the viewed frame, extending forward near the buffer start or using all available footage', () => {
  assert.deepEqual(selectAt(15, 105, 105), { marker: 105, from: 97, to: 105 })
  assert.deepEqual(selectAt(15, 105, 82), { marker: 82, from: 74, to: 82 })
  assert.deepEqual(selectAt(15, 105, 15), { marker: 15, from: 15, to: 23 })
  assert.deepEqual(selectAt(0, 4, 4), { marker: 4, from: 0, to: 4 })
  assert.deepEqual(selectAt(0, 4, 0.5), { marker: 0.5, from: 0, to: 4 })
  assert.equal(stamp(59.96), '1:00.0')
  assert.equal(stamp(3661.4), '1:01:01.4')
  assert.equal(stamp(7200), '2:00:00.0')
})

test('Live growth, seeking and dragging cannot move the original clip point', () => {
  const clip = selectAt(0, 90, 90)
  const drag = (part, delta) => Object.assign(clip, adjust(clip, part, delta, 0, 110))
  drag('seek', -45)
  assert.deepEqual(clip, { marker: 90, from: 82, to: 90 })
  drag('to', 20)
  assert.deepEqual(clip, { marker: 90, from: 82, to: 110 })
  drag('move', -95)
  assert.deepEqual(clip, { marker: 90, from: 0, to: 28 })
  drag('from', 40)
  assert.deepEqual(clip, { marker: 90, from: 27.5, to: 28 })
})

test('Expired selections can be recovered by dragging back into the buffer', () => {
  const clip = { from: 4, to: 24 }
  assert.deepEqual(adjust(clip, 'to', 5, 40, 100), { from: 40, to: 45 })
  assert.deepEqual(adjust(clip, 'from', 10, 40, 100), { from: 40, to: 40.5 })
  assert.deepEqual(adjust(clip, 'move', 22, 40, 100), { from: 40, to: 60 })
})

test('new video occupies reserved space without changing the scale or moving a handle', () => {
  const v = openView(500, 590, 590)
  const clip = selectAt(500, 590, 590)
  const width = () => fraction(v, clip.to) - fraction(v, clip.from)
  const initial = width()
  for (const edge of [590, 592, 605, 630]) {
    assert.equal(timeOnView(v, 1, 500, edge), Math.min(edge, 605))
    assert.equal(timeOnView(v, fraction(v, clip.from), 500, edge), clip.from)
    assert.equal(width(), initial)
  }
  pan(v, 525, 500, 630)
  assert.equal(timeOnView(v, 1, 500, 630), 630)
  assert(Math.abs(width() - initial) < 1e-8)
  assert.equal(v.origin, 500)
})

test('scroll bounds preserve precision and earlier footage remains reachable when rewound', () => {
  const v = openView(50, 650, 269)
  assert.equal(v.span, 105)
  assert.equal(timeOnView(v, fraction(v, 269), 50, 650), 269)
  reveal(v, 650, 50, 650)
  assert.equal(timeOnView(v, 1, 50, 650), 650)
  pan(v, -500, 60, 655)
  assert.equal(timeOnView(v, 0, 60, 655), 60)
  const small = openView(0, 4, 4)
  assert.equal(timeOnView(small, 1, 0, 4), 4)
  assert.equal(timeOnView(small, 1, 0, 5), 5)
})
test('initial loop avoids Twitch Auto switches unless they would shrink the clip below 5s', () => {
  assert.deepEqual(selectAt(0, 25, 12, [3, 5, 18]), { from: 5, to: 12, marker: 12 })
  assert.deepEqual(selectAt(0, 25, 12, [11]), { from: 4, to: 12, marker: 12 })
  assert.deepEqual(selectAt(0, 55, 49, [4, 8]), { from: 41, to: 49, marker: 49 })
})
