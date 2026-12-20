import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { upsampler16to24 } from './resample.ts'

const pcm = (samples: number[]): Uint8Array => {
  const b = Buffer.alloc(samples.length * 2)
  samples.forEach((v, i) => b.writeInt16LE(v, i * 2))
  return new Uint8Array(b)
}
const samples = (bytes: Uint8Array): number[] => {
  const b = Buffer.from(bytes)
  return Array.from({ length: b.length / 2 }, (_, i) => b.readInt16LE(i * 2))
}

describe('16 → 24 kHz upsampling (mic to Azure)', () => {
  it('a 20 ms chunk (320 samples) becomes 480, steadily', () => {
    const up = upsampler16to24()
    const chunk = pcm(new Array(320).fill(1000))
    const sizes = [1, 2, 3, 4].map(() => samples(up(chunk)).length)
    // the very first chunk starts on its own first sample, so it is one short; then exactly 480
    assert.ok(sizes[0] >= 479 && sizes[0] <= 480)
    assert.deepEqual(sizes.slice(1), [480, 480, 480])
  })

  it('keeps a constant level constant and interpolates a ramp', () => {
    const up = upsampler16to24()
    assert.ok(samples(up(pcm(new Array(320).fill(-1234)))).every((v) => v === -1234))
    const ramp = samples(upsampler16to24()(pcm([0, 300, 600, 900])))
    assert.deepEqual(ramp, [0, 200, 400, 600, 800])
  })

  it('chunked gives exactly the same stream as one piece', () => {
    const signal = Array.from({ length: 960 }, (_, i) => Math.round(8000 * Math.sin(i / 7)))
    const whole = samples(upsampler16to24()(pcm(signal)))
    const up = upsampler16to24()
    const parts = [signal.slice(0, 320), signal.slice(320, 641), signal.slice(641)].flatMap((s) => samples(up(pcm(s))))
    assert.deepEqual(parts, whole)
    assert.equal(whole.length, 1439) // 960 × 1.5, less the first half-step
  })
})
