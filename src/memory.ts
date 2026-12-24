// One coordinator in the offscreen document shares these limits across workers.
export const GiB = 1024 ** 3
export const fallbackBudget = GiB / 4
export const checkInterval = 10_000
export type Reading = { capacity: number; availableCapacity: number }
export function ceiling(info?: Reading) {
  return info && Number.isFinite(info.capacity) && info.capacity > 0
    ? Math.floor(info.capacity / 10)
    : fallbackBudget
}

// Shrink immediately. Leave a margin on recovery so the freed memory doesn't
// cause the recorder to immediately fill up and trigger the same warning again.
export function budget(info: Reading | undefined, previous: number, used: number) {
  if (
    !info ||
    !Number.isFinite(info.capacity) ||
    info.capacity <= 0 ||
    !Number.isFinite(info.availableCapacity) ||
    info.availableCapacity < 0
  )
    return Math.min(previous, fallbackBudget)
  const max = ceiling(info)
  const reserve = Math.min(max, 4 * GiB)
  const free = info.availableCapacity
  if (free < reserve / 2) return Math.floor(max / 4)
  if (free < reserve) return Math.floor(max / 2)
  if (previous >= max) return max
  const room = Math.floor(free - reserve * 1.25)
  return Math.min(max, Math.max(previous, used + Math.max(0, room)))
}

export type Consumer = { bytes: number; editing: boolean }

// Share unused space. When full, give editors three shares to each normal
// stream's one, lending unused shares to streams that can actually use them.
export function limits(total: number, streams: Consumer[]) {
  let weight = 0,
    used = 0
  const rows = streams.map(({ bytes, editing }, index) => {
    const w = editing ? 3 : 1
    weight += w
    used += bytes
    return { index, bytes, w }
  })
  const room = Math.min(16 * 1024 ** 2, total / (8 * weight))
  // Keep grants stable while everyone fits, avoiding per-stream messages
  // on routine memory checks.
  if (rows.every(({ bytes, w }) => bytes + room * w <= Math.floor((total * w) / weight)))
    return rows.map(({ w }) => Math.floor((total * w) / weight))
  if (total - used >= room * weight)
    return rows.map(({ bytes, w }) => bytes + Math.floor(((total - used) * w) / weight))
  // Sort by demand per share. Consumers below their fair allocation get
  // their current footage plus some space to ingest the next fragments.
  const result: number[] = []
  for (const { index, bytes, w } of rows.sort((a, b) => a.bytes / a.w - b.bytes / b.w)) {
    const grant = Math.floor(Math.min(bytes + room * w, (total * w) / weight))
    result[index] = grant
    total -= grant
    weight -= w
  }
  return result
}
