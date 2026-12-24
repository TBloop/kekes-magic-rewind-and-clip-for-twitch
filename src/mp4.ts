import { AppendOnlyStreamTarget, Mp4OutputFormat, Output } from 'mediabunny'

// Write in pieces so a long clip never needs one contiguous output buffer.
export function mp4Output(fragmented = false) {
  const parts: Blob[] = []
  const target = new AppendOnlyStreamTarget(
    new WritableStream<Uint8Array>({
      write(bytes) {
        parts.push(new Blob([bytes as Uint8Array<ArrayBuffer>]))
      },
    }),
  )
  const format = new Mp4OutputFormat({ fastStart: fragmented ? 'fragmented' : 'in-memory' })
  const output = new Output({ target, format })
  async function finish() {
    await output.finalize()
    return new Blob(parts, { type: 'video/mp4' })
  }
  return { output, finish }
}
