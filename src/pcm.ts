// The platform carries audio as 16-bit signed little-endian PCM, one channel;
// sherpa-onnx takes samples as floats from -1 to 1.

export function floatOf(audio: Uint8Array): Float32Array {
  const view = new DataView(audio.buffer, audio.byteOffset, audio.byteLength);
  const samples = new Float32Array(audio.byteLength >> 1);
  for (let index = 0; index < samples.length; index += 1) samples[index] = view.getInt16(index * 2, true) / 32768;
  return samples;
}
