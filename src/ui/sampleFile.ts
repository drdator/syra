/**
 * Audio files as samples: what the sampler's pads take. A WAV with plain frames is read here as
 * it is; anything else (MP3, AAC, Ogg, FLAC, whatever the browser plays) goes through the
 * browser's decoder. Either way it comes out as sampleFromAudio makes it: short, mono, coarse.
 */
import { audioFromWav, sampleFromAudio, sampleName, type SampleData } from '../model/samples';

/** The sample a file holds, or null if there is no sound in it. Rejects if it is not audio. */
export async function decodeSample(file: Blob): Promise<SampleData | null> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const wav = audioFromWav(bytes);
  if (wav) return sampleFromAudio(wav.channels, wav.rate);
  const Offline = window.OfflineAudioContext ?? (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
  if (!Offline) throw new Error('this browser cannot read audio files');
  // An offline context decodes without an output and without a click to allow it.
  const buffer = await new Offline(1, 1, 44100).decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
  return sampleFromAudio(channels, buffer.sampleRate);
}

/** The first audio file among what was dropped or picked, or null. */
export function audioFile(list: FileList | null | undefined): File | null {
  for (const f of Array.from(list ?? [])) {
    if (f.type.startsWith('audio/') || f.type.startsWith('video/') || /\.(wav|aiff?|mp3|m4a|aac|ogg|oga|opus|flac|webm)$/i.test(f.name)) return f;
  }
  return null;
}

export { sampleName };
