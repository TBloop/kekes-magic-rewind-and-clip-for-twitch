export const GiB = 1024 ** 3
export const largeWindowSeconds = 3600
export const ramWarningRatio = 0.1
export type Reading = { capacity: number; availableCapacity: number }

export function estimatedBytes(seconds: number, kbps: number) {
  return Math.max(0, seconds * kbps * 125)
}

export function exceedsRamThreshold(seconds: number, kbps: number, info?: Reading) {
  if (seconds < largeWindowSeconds) return false
  if (!info || !Number.isFinite(info.capacity) || info.capacity <= 0) return true
  return estimatedBytes(seconds, kbps) > info.capacity * ramWarningRatio
}

export function ramSharePercent(seconds: number, kbps: number, capacity: number) {
  if (!Number.isFinite(capacity) || capacity <= 0) return 0
  return Math.round((estimatedBytes(seconds, kbps) / capacity) * 100)
}

export function formatSystemRam(capacity: number) {
  const gib = capacity / GiB
  return (gib >= 8 ? Math.round(gib) : Number(gib.toFixed(1))) + ' GB'
}
