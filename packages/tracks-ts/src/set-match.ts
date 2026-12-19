import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const fps = 20;
const minimumCorrelation = 0.55;
const edges = [2, 6, 10, 16, 25, 40, 64, 100, 160, 240];
const bands = edges.length - 1;

// FFmpeg emits a 256-bin spectrum every 400 samples at 8 kHz. Pool nearby
// frequencies so modest pitch changes don't invalidate a DJ's mix.
async function spectrum(path: string, start: number, duration: number, signal?: AbortSignal) {
  const { stdout } = await run(
    process.env.FFMPEG_PATH ?? "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-ss",
      String(start),
      "-t",
      String(duration),
      "-i",
      path,
      "-filter_complex",
      "[0:a:0]aformat=channel_layouts=mono:sample_rates=8000,showspectrum=s=1x256:slide=fullframe:color=intensity:scale=log:overlap=0.21875:legend=0,format=gray",
      "-an",
      "-c:v",
      "rawvideo",
      "-f",
      "rawvideo",
      "-",
    ],
    { encoding: "buffer", maxBuffer: 16 * 1024 * 1024, signal },
  );
  const frames = Math.floor(stdout.length / 256);
  const data = new Float32Array(frames * bands);
  for (let band = 0; band < bands; band++) {
    const lo = edges[band]!,
      hi = edges[band + 1]!;
    let sum = 0,
      squares = 0;
    for (let frame = 0; frame < frames; frame++) {
      let value = 0;
      for (let f = lo; f < hi; f++) value += stdout[frame * 256 + 255 - f]!;
      value /= hi - lo;
      data[frame * bands + band] = value;
      sum += value;
      squares += value * value;
    }
    const mean = sum / frames,
      scale = Math.sqrt(Math.max(1, squares / frames - mean * mean));
    for (let i = band; i < data.length; i += bands) data[i] = (data[i]! - mean) / scale;
  }
  // Suppress shared volume changes (e.g. four-on-the-floor kicks).
  for (let i = 0; i < data.length; i += bands) {
    let sum = 0;
    for (let j = 0; j < bands; j++) sum += data[i + j]!;
    for (let j = 0; j < bands; j++) data[i + j] = data[i + j]! - sum / bands;
  }
  return data;
}

export function setMatcher(path: string, start: number, end: number, signal?: AbortSignal) {
  const duration = Math.min(75, end - start);
  const margin = end - start - duration;
  const positions = margin > 30 ? [margin / 2, 0, margin] : [margin / 2];
  const references = new Map<number, Float32Array>();
  return async (candidate: string, seconds: number) => {
    const track = await spectrum(candidate, 0, seconds, signal);
    // A transition or live edit may cover the middle of the cue.
    for (const position of positions) {
      signal?.throwIfAborted();
      const mix =
        references.get(position) ?? (await spectrum(path, start + position, duration, signal));
      references.set(position, mix);
      if (alignment(mix, track) >= minimumCorrelation) return;
    }
    throw new Error(`Recording does not align with the source set at ${start}s`);
  };
}

// Search one tempo and offset across five interior windows. Independent
// maxima would let unrelated loops in a remix pass as the same recording.
function alignment(mix: Float32Array, track: Float32Array) {
  const length = Math.floor(mix.length / bands),
    frames = Math.floor(track.length / bands);
  const width = Math.min(8 * fps, Math.floor(length / 7));
  if (width < 2 * fps || frames < width) return 0;
  const starts = [0.1, 0.3, 0.5, 0.7, 0.9].map((f) => Math.floor((length - width) * f));
  let best = 0;
  for (let index = 0; index <= 48; index++) {
    const step = (index % 2 === 0 ? 1 : -1) * Math.ceil(index / 2);
    const rate = 1 + step * 0.005;
    const offsets = Int32Array.from({ length }, (_, i) => Math.round(i * rate) * bands);
    let peak = 0,
      lag = 0;
    for (
      let shift = -offsets[starts[1]!]!;
      shift < track.length - offsets[starts[3]! + width]!;
      shift += 2 * bands
    ) {
      let score = 0;
      for (const start of starts) {
        for (let t = start; t < start + width; t += 13) {
          const at = shift + offsets[t]!;
          if (at < 0 || at >= track.length) continue;
          for (let j = 0; j < bands; j++) score += mix[t * bands + j]! * track[at + j]!;
        }
      }
      if (score > peak) {
        peak = score;
        lag = shift;
      }
    }
    const scores = starts.map((start) => {
      let highest = 0;
      for (let shift = lag - 3 * bands; shift <= lag + 3 * bands; shift += bands) {
        if (shift + offsets[start]! < 0 || shift + offsets[start + width - 1]! >= track.length)
          continue;
        let cross = 0,
          x2 = 0,
          y2 = 0;
        for (let t = start; t < start + width; t++) {
          const at = shift + offsets[t]!;
          for (let j = 0; j < bands; j++) {
            const x = mix[t * bands + j]!,
              y = track[at + j]!;
            cross += x * y;
            x2 += x * x;
            y2 += y * y;
          }
        }
        highest = Math.max(highest, cross / Math.sqrt(Math.max(1, x2 * y2)));
      }
      return highest;
    });
    best = Math.max(best, scores.sort((a, b) => b - a)[2]!);
    if (best >= minimumCorrelation) break;
  }
  return best;
}
