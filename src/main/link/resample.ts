// The mic sends 16 kHz (Gemini and the wake word want that); Azure's realtime API only takes 24 kHz
// PCM. So the Azure link upsamples each 20 ms chunk: 320 samples in, 480 out.
//
// Linear interpolation. Good enough for speech going to a speech model (no music, no hi-fi).
// ponytail: linear, no low-pass filter; a polyphase filter if transcription quality ever suffers.
//
// It keeps state between chunks (the last sample, and where the next output sample falls), so a
// stream cut into chunks comes out exactly as if it had been resampled in one piece.

export function upsampler16to24(): (pcm: Uint8Array) => Uint8Array {
  let prev = 0 // the last input sample of the previous chunk (position 0 below)
  let t3 = 3 // where the next output sample falls, in THIRDS of an input sample; input i sits at 3(i+1)
  return (pcm) => {
    const input = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength & ~1)
    const n = input.length / 2
    const at = (i: number): number => (i === 0 ? prev : input.readInt16LE((i - 1) * 2))
    const out: number[] = []
    // Positions: 0 = prev, 1..n = this chunk. 16 → 24 kHz = one output every 2/3 of an input sample.
    while (t3 < 3 * n) {
      const i = Math.floor(t3 / 3)
      const a = at(i)
      out.push(Math.round(a + ((at(i + 1) - a) * (t3 % 3)) / 3))
      t3 += 2
    }
    t3 -= 3 * n
    if (n > 0) prev = at(n)
    const bytes = Buffer.alloc(out.length * 2)
    out.forEach((v, k) => bytes.writeInt16LE(v, k * 2))
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length)
  }
}
