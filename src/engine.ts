import { Ring } from './media.ts'
import { message, rewindSeconds } from './shared.ts'

const ring = new Ring()
let queue = Promise.resolve()
const send = (data: unknown) => self.postMessage(data)
self.onmessage = ({ data: m }) => {
  queue = queue
    .then(async () => {
      if (m.type === 'cut') ring.cut(m.reset, m.at)
      if (m.type === 'window') {
        ring.seconds = rewindSeconds(m.seconds)
        ring.prune()
      }
      if (m.type === 'budget') {
        ring.byteLimit = m.bytes
        if (ring.storedBytes <= ring.byteLimit) return
        ring.prune()
      }
      if (m.type === 'edit') {
        ring.editingFrom = m.start
        ring.prune()
      }
      if (m.type === 'data') await ring.ingest(m)
      if (m.type === 'render') {
        // Snapshot selection before the next append. Mux jobs can overlap.
        ring
          .render(m.from, m.to, m.anchor, m.kind)
          .then((result) => send({ id: m.id, result }))
          .catch((e) => send({ id: m.id, error: message(e) }))
      } else if (m.type === 'segments') {
        ring
          .renderSegments(m.from, m.to)
          .then((result) => send({ id: m.id, result }))
          .catch((e) => send({ id: m.id, error: message(e) }))
      } else send({ stats: ring.stats() })
    })
    .catch((e) => send({ issue: message(e) }))
}
