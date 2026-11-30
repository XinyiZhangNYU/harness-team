import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { L, type NoticeText } from '../../shared/notices.ts';
import {
  VOICE_DICTATION_MAX_SECONDS,
  VOICE_MAX_SECONDS,
  VOICE_SAMPLE_RATE,
  type VoiceDictationStart,
  type VoiceDictationState,
  type VoiceState,
  type VoiceStatus,
  type VoiceTranscript,
} from '../../shared/protocol.ts';
import type { EventBus } from './events.ts';

/**
 * Voice input (docs/VOICE_INPUT_DESIGN.md): an optional component that turns a recording into text on this computer.
 *
 * The model is not part of the app: it is downloaded into `<dataDir>/voice/<model>/` when the user wants it (the
 * Windows installer's checkbox, or Settings), each file checked against its pinned size and SHA-256. Recognition runs
 * in sherpa-onnx (`sherpa-onnx-node`, native, on libuv's thread pool, so Core's event loop is not blocked); the model is
 * loaded at the first recording and let go after a while without one. Nothing is sent anywhere.
 *
 * SenseVoice is made for short utterances: given a long recording in one piece it drops most of the later sentences.
 * A voice activity detector (Silero VAD, downloaded with the model) cuts recordings at the speaker's pauses, and each
 * piece is recognized on its own. The same cutting lets dictation show the words while the user speaks (`Dictation`).
 */

export interface VoiceFile {
  name: string;
  bytes: number;
  sha256: string;
  /**
   * Tried in order until one delivers the whole file with the right SHA-256: a source that fails, or whose file does
   * not match, is followed by the next (a partial download resumes there; a mismatching file starts over).
   */
  urls: string[];
}

export interface VoiceModelSpec {
  /** Folder under `<dataDir>/voice/`. */
  dir: string;
  name: string;
  license: string;
  model: string;
  tokens: string;
  /** The voice activity detector's model (Silero VAD); absent (tests) = recordings are recognized in one piece. */
  vad?: string;
  files: VoiceFile[];
  /** Written next to the files (attribution the model license asks for). */
  notice: string;
  /** The model license's full text, copied next to the files as MODEL_LICENSE.txt. */
  licenseFile: string | null;
}

// The official SenseVoice Small weights as converted by sherpa-onnx (int8). Pinned to one revision of the repository:
// sherpa-onnx's newer "2025-09-09" conversion comes from a third party's Cantonese fine-tune, not the official weights.
const HF_REPO = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17';
const HF_REV = '2365baeacb507f821a0c8120fcee3d484dba7a07';
const hf = (file: string) => [`https://huggingface.co/${HF_REPO}/resolve/${HF_REV}/${file}`, `https://hf-mirror.com/${HF_REPO}/resolve/${HF_REV}/${file}`];
// Silero VAD v5 (MIT), the copy the sherpa-onnx project publishes, pinned to one revision of its repository.
const VAD_REPO = 'csukuangfj/vad';
const VAD_REV = 'fba88cd2e921609e7675c3aaf51e0b9b295da4bc';
const vadUrls = (file: string) => [`https://huggingface.co/${VAD_REPO}/resolve/${VAD_REV}/${file}`, `https://hf-mirror.com/${VAD_REPO}/resolve/${VAD_REV}/${file}`];
const SILERO_LICENSE = `MIT License

Copyright (c) 2020-present Silero Team

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

export const SENSEVOICE_SMALL: VoiceModelSpec = {
  dir: 'sensevoice-small-int8-2024-07-17',
  name: 'SenseVoice Small',
  license: 'FunASR Model License 1.1',
  model: 'model.int8.onnx',
  tokens: 'tokens.txt',
  vad: 'silero_vad_v5.onnx',
  files: [
    { name: 'model.int8.onnx', bytes: 239_233_841, sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51', urls: hf('model.int8.onnx') },
    { name: 'tokens.txt', bytes: 315_894, sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc', urls: hf('tokens.txt') },
    // Added after the first release: a component installed before gets only this file at the next start.
    { name: 'silero_vad_v5.onnx', bytes: 2_313_101, sha256: '6b99cbfd39246b6706f98ec13c7c50c6b299181f2474fa05cbc8046acc274396', urls: vadUrls('silero_vad_v5.onnx') },
  ],
  notice: [
    'SenseVoice Small by FunASR / FunAudioLLM (Alibaba Group).',
    'Model card: https://huggingface.co/FunAudioLLM/SenseVoiceSmall',
    'License: FunASR Model Open Source License Agreement v1.1 - https://github.com/modelscope/FunASR/blob/main/MODEL_LICENSE',
    `ONNX (int8) conversion by the k2-fsa sherpa-onnx project: https://huggingface.co/${HF_REPO} (revision ${HF_REV})`,
    'Downloaded by Harness Team for voice input; recordings are recognized on this computer only.',
    'The license text is in MODEL_LICENSE.txt next to this file.',
    '',
    'silero_vad_v5.onnx: Silero VAD v5 by the Silero Team (https://github.com/snakers4/silero-vad), MIT License;',
    `copy published by the k2-fsa sherpa-onnx project: https://huggingface.co/${VAD_REPO} (revision ${VAD_REV})`,
    '',
    SILERO_LICENSE,
    '',
  ].join('\n'),
  // Packaged with the app (package.json build.files).
  licenseFile: fileURLToPath(new URL('../../docs/licenses/FUNASR_MODEL_LICENSE_1.1.txt', import.meta.url)),
};

/** Speech the detector found: sample positions from the start of the recording. */
export interface SpeechSegment {
  start: number;
  length: number;
}

/** Finds the speech in one recording as it comes in (Silero VAD). */
export interface VoiceActivity {
  accept(samples: Float32Array): void;
  /** The recording ended: speech still going on becomes a segment. */
  flush(): void;
  /** Someone is speaking now. */
  speaking(): boolean;
  /** Segments found since the last call (each ends at a pause, or after SEGMENT_MAX_SECONDS). */
  take(): SpeechSegment[];
}

export interface Recognizer {
  transcribe(samples: Float32Array): Promise<string>;
  /** A detector for one recording; absent (tests) = recordings are recognized in pieces of SEGMENT_MAX_SECONDS. */
  createVad?(): VoiceActivity;
}
export type LoadRecognizer = (paths: { model: string; tokens: string; vad: string | null }) => Promise<Recognizer>;

export class VoiceError extends Error {
  readonly status: number;
  readonly notice: NoticeText;
  constructor(status: number, notice: NoticeText) {
    super('zh' in notice ? notice.zh : 'voice input error');
    this.status = status;
    this.notice = notice;
  }
}

export interface VoiceServiceOptions {
  dataDir: string;
  bus: EventBus;
  /**
   * The Windows installer's choice (`1` / `0`), left for the first start after installing (HT_VOICE_CHOICE_FILE).
   * Read once and deleted.
   */
  choiceFile?: string | null;
  /** Tests: the model, the network, the recognizer, the idle time and the platform check. */
  spec?: VoiceModelSpec;
  fetch?: typeof fetch;
  loadRecognizer?: LoadRecognizer;
  idleMs?: number;
  supported?: boolean;
  /** Tests: deleting the model folder (false = a file was held). */
  removeDir?: (dir: string) => boolean;
}

interface SavedState {
  wanted: boolean;
  /** Files whose SHA-256 was checked, as they were then (a changed size or time means checking again). */
  verified: Record<string, { bytes: number; mtimeMs: number }>;
}

const IDLE_MS = 10 * 60_000;
const PUBLISH_MS = 300;
/** Shortest recording worth recognizing (0.2 s), and the longest accepted (a second of slack over the limit). */
const MIN_SAMPLES = VOICE_SAMPLE_RATE / 5;
const MAX_SAMPLES = (VOICE_MAX_SECONDS + 1) * VOICE_SAMPLE_RATE;
export const VOICE_UPLOAD_MAX = MAX_SAMPLES * 2;
/** Dictation: audio of one request (the page sends every fraction of a second; more after a stall), the whole length. */
export const DICTATION_UPLOAD_MAX = 30 * VOICE_SAMPLE_RATE * 2;
const DICTATION_MAX_SAMPLES = (VOICE_DICTATION_MAX_SECONDS + 1) * VOICE_SAMPLE_RATE;
/** A dictation nothing was sent to for this long is dropped (the page went away). */
const DICTATION_IDLE_MS = 60_000;
/** An ended dictation's answer is kept this long, for an end request sent again. */
const DICTATION_RESULT_MS = 60_000;
const MAX_DICTATIONS = 4;

/** Phase 1 is Windows only (the runtime's macOS / Linux libraries need their own loading; not done yet). */
function runtimeSupported(): boolean {
  if (process.platform !== 'win32') return false;
  try {
    const req = createRequire(import.meta.url);
    const main = req.resolve('sherpa-onnx-node');
    createRequire(main).resolve(`sherpa-onnx-win-${process.arch}/package.json`);
    return true;
  } catch {
    return false;
  }
}

interface SherpaModule {
  OfflineRecognizer: {
    createAsync(config: unknown): Promise<{
      createStream(): { acceptWaveform(w: { sampleRate: number; samples: Float32Array }): void };
      decodeAsync(stream: unknown): Promise<void>;
      getResult(stream: unknown): { text?: string };
    }>;
  };
  Vad: new (
    config: unknown,
    bufferSeconds: number,
  ) => {
    acceptWaveform(samples: Float32Array): void;
    isEmpty(): boolean;
    isDetected(): boolean;
    front(enableExternalBuffer?: boolean): { start: number; samples: Float32Array };
    pop(): void;
    flush(): void;
  };
}

/** A speech segment is cut after this long even without a pause (SenseVoice stays accurate on such pieces). */
export const SEGMENT_MAX_SECONDS = 20;

export const sherpaRecognizer: LoadRecognizer = async (paths) => {
  const sherpa = createRequire(import.meta.url)('sherpa-onnx-node') as SherpaModule;
  const rec = await sherpa.OfflineRecognizer.createAsync({
    featConfig: { sampleRate: VOICE_SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: paths.model, useInverseTextNormalization: 1 },
      tokens: paths.tokens,
      numThreads: 2,
      provider: 'cpu',
      debug: 0,
    },
  });
  const vadModel = paths.vad;
  return {
    async transcribe(samples) {
      const stream = rec.createStream();
      stream.acceptWaveform({ sampleRate: VOICE_SAMPLE_RATE, samples });
      await rec.decodeAsync(stream);
      return String(rec.getResult(stream).text ?? '');
    },
    createVad: vadModel
      ? () => {
          // A pause of half a second ends a segment (a sentence, mostly); a few milliseconds of work per call, so it
          // runs on the event loop.
          const vad = new sherpa.Vad(
            {
              sileroVad: { model: vadModel, threshold: 0.5, minSilenceDuration: 0.5, minSpeechDuration: 0.25, windowSize: 512, maxSpeechDuration: SEGMENT_MAX_SECONDS },
              sampleRate: VOICE_SAMPLE_RATE,
              numThreads: 1,
              provider: 'cpu',
              debug: 0,
            },
            SEGMENT_MAX_SECONDS + 10,
          );
          return {
            accept: (samples) => vad.acceptWaveform(samples),
            flush: () => vad.flush(),
            speaking: () => vad.isDetected(),
            take: () => {
              const out: SpeechSegment[] = [];
              while (!vad.isEmpty()) {
                // A copy: Electron does not allow buffers that point into native memory.
                const seg = vad.front(false);
                out.push({ start: Number(seg.start), length: seg.samples.length });
                vad.pop();
              }
              return out;
            },
          };
        }
      : undefined,
  };
};

const RATE = VOICE_SAMPLE_RATE;
/** Audio kept around a segment when it is recognized (the detector cuts close to the words). */
const PAD_BEFORE = Math.round(0.3 * RATE);
const PAD_AFTER = Math.round(0.2 * RATE);
/** Speech is detected a little after it starts: the words being said now are recognized from this much earlier. */
const LOOKBACK = Math.round(0.6 * RATE);
/** The words being said are recognized again after at least this much more audio (or twice the last run's time). */
const PARTIAL_EVERY = Math.round(0.5 * RATE);
const SEGMENT_MAX_SAMPLES = SEGMENT_MAX_SECONDS * RATE;
/**
 * The detector takes audio in frames of its window (512 samples, 32 ms). Given more at once, sherpa-onnx counts the
 * whole block as speech if any window in it is, so a pause inside a large block is not seen: audio that arrives in
 * large pieces (a slow connection, a recording sent whole) would come out as one long segment, losing its later words.
 */
export const VAD_FRAME = 512;
/**
 * A voice too quiet for the detector (trailing off, away from the microphone): stretches louder than the background
 * (4× its level, and at least -80 dBFS) while the detector hears no speech, at least 0.3 s of it, ended by half a
 * second below that, are recognized too.
 */
const QUIET_MIN_RMS = 1e-4;
const QUIET_OVER_FLOOR = 4;
/** The background level is the quietest frame of the last this many seconds. */
const FLOOR_SECONDS = 5;
/** A quiet stretch is brought to this level (with at most this gain) before it is checked for speech and recognized. */
const QUIET_TARGET_RMS = 0.05;
const QUIET_MAX_GAIN = 1000;
/** Where a piece that grew too long is cut: at the quietest moment of its last this many samples. */
const CUT_SEARCH = 4 * RATE;
const QUIET_MIN_SAMPLES = Math.round(0.3 * RATE);
const QUIET_END_SAMPLES = Math.round(0.5 * RATE);
/** What the model hears in breathing or room noise; dropped when that is all a quiet stretch held. */
const FILLER_ONLY = /^(?:[嗯啊呃哦唔呀诶欸哎嗨]|um+|uh+|mm+|hmm+|ah+|oh+|yeah)(?:[\s,，.。!！?？]*(?:[嗯啊呃哦唔呀诶欸哎嗨]|um+|uh+|mm+|hmm+|ah+|oh+|yeah))*[\s,，.。!！?？]*$/iu;

/** Puts recognized pieces together: Chinese runs on, a Latin word or number after one gets a space. */
export function joinTranscripts(parts: string[]): string {
  let out = '';
  for (const p of parts) {
    if (!p) continue;
    if (out && /[\p{Script=Latin}\d.,!?;:)]$/u.test(out) && /^[\p{Script=Latin}\d(]/u.test(p)) out += ' ';
    out += p;
  }
  return out;
}

/**
 * One recording cut at the speaker's pauses: each finished segment is recognized on its own (settled text), and the
 * segment still being spoken is recognized again now and then (partial text, replaced as it grows). The detector gets
 * the audio in frames of VAD_FRAME, however it arrived. A voice too quiet for the detector is found by its loudness
 * and recognized too. Recognitions run one at a time through `recognize` (the service's queue). Without a detector
 * the recording is recognized at the end, in pieces of SEGMENT_MAX_SECONDS.
 */
export class Dictation {
  private readonly vad: VoiceActivity | null;
  /** A fresh detector, to check a quiet stretch for speech once it is brought to a normal level. */
  private readonly makeVad: (() => VoiceActivity) | null;
  private readonly recognize: (samples: Float32Array) => Promise<string>;
  /** Audio not needed any more is dropped: `buf[0]` is sample `base` of the recording. */
  private buf = new Float32Array(8 * RATE);
  private base = 0;
  private len = 0;
  /** Samples received. */
  fed = 0;
  /** Samples given to the detector (whole frames; the rest waits for the next push). */
  private framed = 0;
  private readonly finals: string[] = [];
  private partial = '';
  /**
   * Segments found, not recognized yet (with their padding); `quiet`: found by loudness, not by the detector, and
   * `audio` is it brought to a normal level.
   */
  private readonly waiting: { from: number; to: number; quiet: boolean; audio?: Float32Array }[] = [];
  /** Where the last segment's audio ended (the next one does not reach back past it). */
  private cut = 0;
  /** Start of the speech going on now (-1: none). */
  private speechFrom = -1;
  private partialAt = 0;
  private partialWait = PARTIAL_EVERY;
  /** Quiet voice: background level (from the quietest frame of each second), and the stretch going on. */
  private floor = 0;
  private secondMin = Infinity;
  private readonly lastMins: number[] = [];
  /** Where the speech the detector now hears became louder than the background (-1: not known). */
  private onset = -1;
  private quietFrom = -1;
  private quietLast = 0;
  private quietLoud = 0;
  private running: Promise<void> | null = null;
  /** A segment is being recognized (its words are still shown as partial until then). */
  private settling = false;
  private failure: unknown = null;
  ended = false;
  lastSeen = Date.now();

  /** `makeVad`: the detector (one for the recording, more for checking quiet stretches); null = none. */
  constructor(makeVad: (() => VoiceActivity) | null, recognize: (samples: Float32Array) => Promise<string>) {
    this.makeVad = makeVad;
    this.vad = makeVad?.() ?? null;
    this.recognize = recognize;
  }

  state(): VoiceDictationState {
    return { text: joinTranscripts(this.finals), partial: this.partial, received: this.fed };
  }

  push(samples: Float32Array): void {
    if (this.ended) throw new Error('dictation ended');
    if (this.failure) throw this.failure;
    this.lastSeen = Date.now();
    this.append(samples);
    this.fed += samples.length;
    if (this.vad) {
      while (this.framed + VAD_FRAME <= this.fed) this.frame(this.buf.subarray(this.framed - this.base, this.framed - this.base + VAD_FRAME));
      // Too short to be a segment (a cough, a click): what it showed goes away.
      if (this.speechFrom < 0 && !this.waiting.length && !this.settling) this.partial = '';
    }
    this.trim();
    this.kick();
  }

  /** No more audio: the last segment is recognized, and everything is waited for. Returns the whole text. */
  async end(): Promise<string> {
    if (!this.ended) {
      this.ended = true;
      if (this.vad) {
        // The last part of a frame, then whatever speech is still going on.
        if (this.framed < this.fed) this.vad.accept(this.slice(this.framed, this.fed));
        this.framed = this.fed;
        this.vad.flush();
        this.collect();
        this.closeQuiet(true);
      } else {
        // No detector: everything, in pieces the model handles well.
        for (let from = 0; from < this.fed; from += SEGMENT_MAX_SAMPLES) this.waiting.push({ from, to: Math.min(this.fed, from + SEGMENT_MAX_SAMPLES), quiet: false });
      }
      this.speechFrom = -1;
      this.kick();
    }
    while (this.running) await this.running;
    if (this.failure) throw this.failure;
    this.partial = '';
    return joinTranscripts(this.finals);
  }

  /** One frame of VAD_FRAME samples, ending at `framed + VAD_FRAME`. */
  private frame(frame: Float32Array): void {
    this.framed += frame.length;
    this.vad!.accept(frame);
    this.collect();
    const speaking = this.vad!.speaking();
    if (speaking && this.quietFrom >= 0) {
      // The detector hears speech that was already louder than the background: it started there (the detector
      // confirms speech a little late, and a soft beginning would be cut off).
      if (this.onset < 0) this.onset = this.quietFrom;
      this.quietFrom = -1;
    }
    if (speaking) {
      if (this.speechFrom < 0) this.speechFrom = Math.max(this.cut, Math.min(this.framed - LOOKBACK, this.onset >= 0 ? this.onset : Infinity));
      // Speech with hardly a pause: the detector does not end its segment by itself, so a piece is cut off here,
      // at the quietest moment of the last few seconds, before it grows past what the model handles well.
      if (this.framed - this.speechFrom >= SEGMENT_MAX_SAMPLES) this.cutSpeech();
    } else this.speechFrom = -1;
    // Loudness of this frame against the background: the quietest frame of the last few seconds.
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i]! * frame[i]!;
    const rms = Math.sqrt(sum / frame.length);
    this.secondMin = Math.min(this.secondMin, rms);
    if (this.framed % RATE < frame.length) {
      this.lastMins.push(this.secondMin);
      if (this.lastMins.length > FLOOR_SECONDS) this.lastMins.shift();
      this.secondMin = Infinity;
    }
    this.floor = Math.max(1e-6, Math.min(this.secondMin, ...this.lastMins));
    // The detector has it: no stretch of its own.
    if (speaking) return;
    if (rms > Math.max(QUIET_MIN_RMS, this.floor * QUIET_OVER_FLOOR)) {
      if (this.quietFrom < 0) {
        this.quietFrom = this.framed - frame.length;
        this.quietLoud = 0;
      }
      this.quietLast = this.framed;
      this.quietLoud += frame.length;
      // Like the detector's segments, not longer than the model handles well.
      if (this.framed - this.quietFrom >= SEGMENT_MAX_SAMPLES) this.closeQuiet(true);
    } else this.closeQuiet(false);
  }

  /** Ends the quiet stretch going on when it has been quiet long enough (or the recording ended). */
  private closeQuiet(atEnd: boolean): void {
    if (this.quietFrom < 0 || (!atEnd && this.framed - this.quietLast < QUIET_END_SAMPLES)) return;
    if (this.quietLoud >= QUIET_MIN_SAMPLES) this.add(this.quietFrom, this.quietLast, true);
    this.quietFrom = -1;
  }

  private collect(): void {
    for (const seg of this.vad!.take()) {
      const start = this.onset >= 0 ? Math.min(seg.start, this.onset) : seg.start;
      this.onset = -1;
      this.add(start, seg.start + seg.length, false);
      // Speech that goes on (a segment cut for its length) starts again here.
      this.speechFrom = -1;
    }
  }

  private add(start: number, end: number, quiet: boolean): void {
    let from = Math.max(this.cut, this.base, start - PAD_BEFORE);
    const to = Math.min(this.fed, end + PAD_AFTER);
    if (to <= from) return;
    if (quiet) {
      // Louder than the background is not yet speech (a notification sound, a door): only what a detector hears as
      // speech once it is brought to a normal level is recognized, at that level.
      const audio = this.speechAtLevel(from, to);
      if (!audio) return;
      this.cut = to;
      this.waiting.push({ from, to, quiet, audio });
      return;
    }
    // A segment longer than the model handles well is recognized in pieces cut at its quietest moments.
    while (to - from > SEGMENT_MAX_SAMPLES) {
      const at = this.quietestPoint(from + SEGMENT_MAX_SAMPLES - CUT_SEARCH, from + SEGMENT_MAX_SAMPLES);
      this.waiting.push({ from, to: at, quiet: false });
      from = at;
    }
    this.cut = to;
    this.waiting.push({ from, to, quiet });
  }

  /** Cuts the speech going on at its quietest moment of the last few seconds; the rest goes on as a new piece. */
  private cutSpeech(): void {
    const at = this.quietestPoint(Math.max(this.speechFrom + PARTIAL_EVERY, this.framed - CUT_SEARCH), this.framed - Math.round(0.2 * RATE));
    const from = Math.max(this.cut, this.base, (this.onset >= 0 ? Math.min(this.onset, this.speechFrom) : this.speechFrom) - PAD_BEFORE);
    this.onset = -1;
    if (at > from) this.waiting.push({ from, to: at, quiet: false });
    this.cut = at;
    this.speechFrom = at;
    this.partialAt = at;
  }

  /** The middle of the quietest frame between `lo` and `hi` (sample positions of the recording). */
  private quietestPoint(lo: number, hi: number): number {
    const a = Math.max(lo, this.base);
    const b = Math.min(hi, this.base + this.len);
    let best = Math.round((a + b) / 2);
    let least = Infinity;
    for (let at = a; at + VAD_FRAME <= b; at += VAD_FRAME / 2) {
      let sum = 0;
      for (let i = at - this.base; i < at - this.base + VAD_FRAME; i++) sum += this.buf[i]! * this.buf[i]!;
      if (sum < least) {
        least = sum;
        best = at + VAD_FRAME / 2;
      }
    }
    return best;
  }

  /**
   * A quiet stretch brought to a normal speech level, if a fresh detector hears speech in it at that level (null:
   * it does not, or there is no detector to ask).
   */
  private speechAtLevel(from: number, to: number): Float32Array | null {
    if (!this.makeVad) return null;
    const audio = this.slice(from, to);
    let sum = 0;
    for (const x of audio) sum += x * x;
    const rms = Math.sqrt(sum / Math.max(1, audio.length));
    if (!rms) return null;
    const gain = Math.min(QUIET_MAX_GAIN, QUIET_TARGET_RMS / rms);
    const level = audio.map((x) => Math.max(-1, Math.min(1, x * gain)));
    const vad = this.makeVad();
    for (let i = 0; i + VAD_FRAME <= level.length; i += VAD_FRAME) vad.accept(level.subarray(i, i + VAD_FRAME));
    // Half a second of quiet after it lets the detector end what it heard.
    const after = new Float32Array(VAD_FRAME);
    for (let i = 0; i < QUIET_END_SAMPLES; i += VAD_FRAME) vad.accept(after);
    vad.flush();
    return vad.take().length ? level : null;
  }

  private partialDue(): boolean {
    return !this.ended && this.speechFrom >= 0 && this.framed - this.speechFrom >= PARTIAL_EVERY && this.framed - this.partialAt >= this.partialWait;
  }

  private kick(): void {
    if (this.running || this.failure) return;
    this.running = this.pump()
      .catch((e) => void (this.failure = e))
      .finally(() => {
        this.running = null;
        if (!this.failure && (this.waiting.length || this.partialDue())) this.kick();
      });
  }

  private async pump(): Promise<void> {
    for (;;) {
      const next = this.waiting.shift();
      if (next) {
        this.settling = true;
        try {
          const text = cleanTranscript(await this.recognize(next.audio ?? this.slice(next.from, next.to)));
          if (text && !(next.quiet && FILLER_ONLY.test(text))) this.finals.push(text);
        } finally {
          this.settling = false;
        }
        // The words being shown as partial are now settled (or were noise).
        if (!this.waiting.length) this.partial = '';
        continue;
      }
      if (!this.partialDue()) return;
      const from = this.speechFrom;
      const to = this.framed;
      this.partialAt = to;
      const t0 = performance.now();
      const text = cleanTranscript(await this.recognize(this.slice(from, to)));
      // Not more often than every two runs' time: a long sentence takes longer to recognize again.
      this.partialWait = Math.max(PARTIAL_EVERY, Math.round(((performance.now() - t0) / 1000) * RATE * 2));
      // A segment that ended meanwhile holds these words: its settled text comes instead.
      if (!this.waiting.length && this.speechFrom === from) this.partial = text;
    }
  }

  private append(samples: Float32Array): void {
    if (this.len + samples.length > this.buf.length) {
      const next = new Float32Array(Math.max(this.buf.length * 2, this.len + samples.length));
      next.set(this.buf.subarray(0, this.len));
      this.buf = next;
    }
    this.buf.set(samples, this.len);
    this.len += samples.length;
  }

  /** A copy (recognition runs later; the buffer moves meanwhile). */
  private slice(from: number, to: number): Float32Array {
    return this.buf.slice(Math.max(0, from - this.base), Math.max(0, to - this.base));
  }

  /** Drops audio no segment, partial, quiet stretch or frame still to come can need. */
  private trim(): void {
    if (!this.vad) return;
    // The detector may place a segment's start a little before it reported speech: some seconds are always kept.
    let keep = Math.min(this.framed, this.fed - 3 * RATE);
    if (this.waiting.length) keep = Math.min(keep, this.waiting[0]!.from);
    if (this.speechFrom >= 0) keep = Math.min(keep, this.speechFrom - PAD_BEFORE);
    if (this.quietFrom >= 0) keep = Math.min(keep, this.quietFrom - PAD_BEFORE);
    if (this.onset >= 0) keep = Math.min(keep, this.onset - PAD_BEFORE);
    const drop = keep - this.base;
    if (drop < 5 * RATE) return;
    this.buf.copyWithin(0, drop, this.len);
    this.len -= drop;
    this.base += drop;
  }
}

/**
 * Fixes only spellings that have one reading (phase 1). Member names, version numbers, dates and paths are left as
 * recognized: the user checks them in the draft (docs/VOICE_INPUT_DESIGN.md §8).
 */
// Each only as a word of its own: not inside an identifier, a file name or a dotted name (`npmrun.js`, `x-npmrun`).
const B = String.raw`(?<![\w@.\/\\-])`;
const E = String.raw`(?![\w\/\\-]|\.\w)`;
const FIXES: [RegExp, string][] = [
  [new RegExp(`${B}npm\\s*run${E}`, 'gi'), 'npm run'],
  [new RegExp(`${B}npm\\s+install${E}`, 'gi'), 'npm install'],
  [new RegExp(`${B}package\\s*\\.?\\s*json${E}`, 'gi'), 'package.json'],
  [new RegExp(`${B}ty?pe\\s?script${E}`, 'gi'), 'TypeScript'],
  [new RegExp(`${B}java\\s?script${E}`, 'gi'), 'JavaScript'],
];
/**
 * Left exactly as recognized. First, wherever they start (also right after Chinese text, with no space before):
 * - a quoted text with a slash or backslash in it (a path that may hold spaces), whatever the quotes;
 * - a Windows path, from its drive letter or `\\server` to where it clearly ends (`C:\项目\tools for x v2\a.ini`).
 * Then, in the rest: links, @mentions, and anything else with a slash or backslash in it, up to the next space (text
 * without spaces around a path, as Chinese is, is kept whole: rather no fix than a broken path).
 */
const QUOTED_PATH = String.raw`(?:"[^"\n]*[\\/][^"\n]*"|“[^”\n]*[\\/][^”\n]*”|'[^'\n]*[\\/][^'\n]*'|‘[^’\n]*[\\/][^’\n]*’|「[^」\n]*[\\/][^」\n]*」|『[^』\n]*[\\/][^』\n]*』|\x60[^\x60\n]*[\\/][^\x60\n]*\x60)`;
// A Windows path (`C:\…`, or a network share `\\server\…`) runs to a clear end: a quote, a line break, the end of the
// text, ", " / "; " / a period before a space or the end, or Chinese sentence punctuation (，。；：！？、) unless another
// `\` or `/` follows it before any space (then the path goes on: `D:\a，b\c.ini`). Spaces, dots, Chinese and brackets
// inside (`tools for x v2`, `.config`, `项目（归档）`, `团队【共享】`) belong to it; text after a path with no punctuation
// in between is kept with it, as its end cannot be told (rather no fix than a broken path).
// A pair of brackets is taken whole, whatever it holds (`项目（归档，2026 年）`, `团队【共享，第二 版】`).
const PATH_STOP = String.raw`\n"“”'‘’「」『』\x60`;
const CN_PUNCT = '，。；：！？、';
const BRACKETED = String.raw`（[^（）\n]*）|【[^【】\n]*】|《[^《》\n]*》|〔[^〔〕\n]*〕|\([^()\n]*\)|\[[^\[\]\n]*\]|\{[^{}\n]*\}`;
const DRIVE_PATH = String.raw`(?<![A-Za-z0-9_\\])(?:[A-Za-z]:[\\/]|\\\\(?=[^\s\\/]))(?:${BRACKETED}|[${CN_PUNCT}](?=[^\s${CN_PUNCT}${PATH_STOP}\\/]*[\\/])|(?![,;]\s|\.(?:\s|$))[^${PATH_STOP}${CN_PUNCT}])*`;
const WHOLE_PATHS = new RegExp(`${QUOTED_PATH}|${DRIVE_PATH}`, 'gu');
const WORD_LIKE = /(?:https?:\/\/|www\.)\S+|@[^\s@]+|\S*[\\/]\S*/giu;
function fixWords(s: string): string {
  for (const [re, to] of FIXES) s = s.replace(re, to);
  return s;
}
/** `fix` applies to the text between the matches of `keep`; the matches stay as they are. */
function around(s: string, keep: RegExp, fix: (s: string) => string): string {
  let result = '';
  let last = 0;
  for (const m of s.matchAll(keep)) {
    result += fix(s.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return result + fix(s.slice(last));
}
export function cleanTranscript(text: string): string {
  const out = text.trim();
  // Silence or noise comes back as a lone "." or "。": no words, nothing to put into the draft.
  if (!/[\p{L}\p{N}]/u.test(out)) return '';
  return around(out, WHOLE_PATHS, (rest) => around(rest, WORD_LIKE, fixWords));
}

async function sha256File(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Deletes the model's folder; false when a file is still held (Windows) and stays until the next try. */
function removeDir(dir: string): boolean {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    return true;
  } catch {
    return false;
  }
}

const HELD = L(
  '语音组件的文件正被其他程序占用，没能删除。关闭占用它的程序后再点“删除”；下次启动时也会再删一次。',
  'A file of the voice component is in use by another program and could not be deleted. Close that program and click Remove again; the next start also tries again.',
);

/** 16-bit little-endian PCM → samples in [-1, 1). */
function toFloat(pcm: Buffer): Float32Array {
  const n = pcm.length >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = pcm.readInt16LE(i * 2) / 32768;
  return out;
}

function errorText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.length > 300 ? `${m.slice(0, 300)}…` : m;
}

export class VoiceService {
  private readonly spec: VoiceModelSpec;
  private readonly root: string;
  private readonly dir: string;
  private readonly stateFile: string;
  private readonly bus: EventBus;
  private readonly fetchImpl: typeof fetch;
  private readonly loader: LoadRecognizer;
  private readonly idleMs: number;
  readonly supported: boolean;
  private readonly removeDir: (dir: string) => boolean;
  private saved: SavedState;
  private status: VoiceStatus = 'absent';
  private progress: { received: number; total: number } | null = null;
  private error: NoticeText | null = null;
  private abort: AbortController | null = null;
  private downloading: Promise<void> | null = null;
  private recognizer: Promise<Recognizer> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly dictations = new Map<string, Dictation>();
  /** Ended dictations: their answer, kept while it is worked out and for DICTATION_RESULT_MS after (`at`: done). */
  private readonly endings = new Map<string, { result: Promise<VoiceTranscript>; at: number }>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private lastPublish = 0;
  private publishTimer: NodeJS.Timeout | null = null;
  private closed = false;
  /** The model folder is there but its record is not: checked at `start`. */
  private recover = false;

  constructor(opts: VoiceServiceOptions) {
    this.spec = opts.spec ?? SENSEVOICE_SMALL;
    this.root = join(opts.dataDir, 'voice');
    this.dir = join(this.root, this.spec.dir);
    this.stateFile = join(this.root, 'state.json');
    this.bus = opts.bus;
    this.fetchImpl = opts.fetch ?? fetch;
    this.loader = opts.loadRecognizer ?? sherpaRecognizer;
    this.idleMs = opts.idleMs ?? IDLE_MS;
    this.supported = opts.supported ?? runtimeSupported();
    this.removeDir = opts.removeDir ?? removeDir;
    const read = this.readSaved();
    this.saved = read.saved;
    const known = this.applyChoice(opts.choiceFile ?? null) || read.ok;
    if (!known && existsSync(this.dir)) {
      // A model folder without a readable record (state.json lost or damaged) is not a removal: its files are kept and
      // checked against the pinned hashes at the start (nothing is downloaded for files that match).
      this.recover = true;
    } else if (!this.saved.wanted && existsSync(this.dir) && !this.removeDir(this.dir)) {
      // The user removed it, but a file was still held then (and still is).
      this.error = HELD;
      this.status = 'error';
      return;
    }
    this.status = this.saved.wanted && this.filesReady() ? 'ready' : 'absent';
  }

  /**
   * After the server is up: a component the user wants but does not have yet is downloaded (again) in the background,
   * and a folder found without its record is checked.
   */
  start(): void {
    if (!this.supported) return;
    if (this.recover) {
      this.recover = false;
      this.saved.wanted = true;
      this.writeSaved();
    }
    if (this.saved.wanted && this.status !== 'ready') this.beginDownload();
  }

  state(): VoiceState {
    return {
      status: this.status,
      wanted: this.saved.wanted,
      supported: this.supported,
      model: { name: this.spec.name, license: this.spec.license, bytes: this.totalBytes() },
      progress: this.status === 'downloading' ? this.progress : null,
      error: this.status === 'error' ? this.error : null,
    };
  }

  /** Install (or retry): the user wants the component; returns at once, progress arrives as `voice.updated`. */
  download(): VoiceState {
    if (!this.supported) throw new VoiceError(400, L('这台电脑的系统暂不支持语音输入', 'Voice input is not available on this system yet'));
    if (!this.saved.wanted) {
      this.saved.wanted = true;
      this.writeSaved();
    }
    if (this.filesReady()) this.setStatus('ready');
    else this.beginDownload();
    return this.state();
  }

  /**
   * Removes the component: stops a download, lets go of the model and deletes its files. When a file is held by
   * another program (Windows), the state says so (`error`) and Remove can be tried again; the next start tries too.
   */
  async remove(): Promise<VoiceState> {
    this.saved.wanted = false;
    this.recover = false;
    this.dictations.clear();
    this.endings.clear();
    await this.stopDownload();
    this.unload();
    await this.queue.catch(() => {});
    const removed = this.removeDir(this.dir);
    this.saved.verified = {};
    this.writeSaved();
    if (removed) this.setStatus('absent');
    else {
      this.error = HELD;
      this.setStatus('error');
    }
    return this.state();
  }

  /**
   * 16 kHz mono 16-bit little-endian PCM → text, cut at the speaker's pauses and recognized piece by piece.
   * Recognitions run one at a time (also those of dictations); the others wait their turn.
   */
  async transcribe(pcm: Buffer): Promise<VoiceTranscript> {
    this.assertReady();
    if (pcm.length % 2 !== 0) throw new VoiceError(400, L('录音格式不对', 'The recording is not in the expected format'));
    const n = pcm.length / 2;
    if (n < MIN_SAMPLES) throw new VoiceError(400, L('录音太短', 'The recording is too short'));
    if (n > MAX_SAMPLES) throw new VoiceError(413, L('录音太长（最长 {n} 秒）', 'The recording is too long (at most {n} seconds)', { n: VOICE_MAX_SECONDS }));
    const rec = await this.loadRecognizer();
    const t0 = performance.now();
    try {
      const d = new Dictation(rec.createVad ?? null, (s) => this.recognizeQueued(s));
      d.push(toFloat(pcm));
      const text = await d.end();
      return { text, audioMs: Math.round((n * 1000) / VOICE_SAMPLE_RATE), ms: Math.round(performance.now() - t0) };
    } finally {
      this.touchIdle();
    }
  }

  /** Opens a dictation (loads the model first if needed). */
  async startDictation(): Promise<VoiceDictationStart> {
    this.assertReady();
    this.sweepDictations();
    if (this.dictations.size >= MAX_DICTATIONS) throw new VoiceError(429, L('同时进行的语音输入太多，请先结束一个', 'Too many voice inputs at once; finish one first'));
    const rec = await this.loadRecognizer();
    this.assertReady();
    const id = randomUUID();
    this.dictations.set(id, new Dictation(rec.createVad ?? null, (s) => this.recognizeQueued(s)));
    this.touchIdle();
    this.sweepTimer ??= setInterval(() => this.sweepDictations(), DICTATION_IDLE_MS / 2);
    this.sweepTimer.unref?.();
    return { id, maxSeconds: VOICE_DICTATION_MAX_SECONDS };
  }

  /**
   * Audio for a dictation, starting at sample `offset` of the recording: what the computer already has (a request
   * sent again) is skipped, a gap is refused. Returns the words so far at once (recognition goes on meanwhile).
   */
  dictationAudio(id: string, offset: number, pcm: Buffer): VoiceDictationState {
    const d = this.dictation(id);
    if (pcm.length % 2 !== 0) throw new VoiceError(400, L('录音格式不对', 'The recording is not in the expected format'));
    if (!Number.isSafeInteger(offset) || offset < 0) throw new VoiceError(400, L('录音位置不对', 'The recording position is not valid'));
    if (offset > d.fed) throw new VoiceError(409, L('语音输入缺了一段录音，请重新开始', 'Part of the recording is missing; please start the voice input again'));
    const skip = Math.min(pcm.length / 2, d.fed - offset);
    const n = pcm.length / 2 - skip;
    if (n > 0) {
      if (d.fed + n > DICTATION_MAX_SAMPLES) {
        throw new VoiceError(413, L('语音输入太长（最长 {n} 分钟）', 'The voice input is too long (at most {n} minutes)', { n: VOICE_DICTATION_MAX_SECONDS / 60 }));
      }
      try {
        d.push(toFloat(pcm.subarray(skip * 2)));
      } catch (e) {
        this.dictations.delete(id);
        throw e instanceof VoiceError ? e : new VoiceError(500, L('语音识别出错：{why}', 'Speech recognition failed: {why}', { why: errorText(e) }));
      }
    }
    d.lastSeen = Date.now();
    this.touchIdle();
    return d.state();
  }

  /**
   * Ends a dictation: waits for the last words and returns the whole text. The answer is kept for a minute: the same
   * request sent again (its answer was lost on the way) gets it again.
   */
  async endDictation(id: string): Promise<VoiceTranscript> {
    const earlier = this.endings.get(id);
    if (earlier) return earlier.result;
    const d = this.dictation(id);
    const t0 = performance.now();
    const result = d.end().then(
      (text): VoiceTranscript => ({ text, audioMs: Math.round((d.fed * 1000) / VOICE_SAMPLE_RATE), ms: Math.round(performance.now() - t0) }),
      (e) => {
        throw e instanceof VoiceError ? e : new VoiceError(500, L('语音识别出错：{why}', 'Speech recognition failed: {why}', { why: errorText(e) }));
      },
    );
    this.dictations.delete(id);
    // Kept while it runs (the last words can take a while), and for DICTATION_RESULT_MS after it is done.
    const kept = { result, at: 0 };
    this.endings.set(id, kept);
    result.then(
      () => void (kept.at = Date.now()),
      () => void (kept.at = Date.now()),
    );
    try {
      return await result;
    } finally {
      this.touchIdle();
    }
  }

  /** Drops a dictation (a recognition already running finishes, and its result is not used). */
  cancelDictation(id: string): void {
    this.dictations.delete(id);
    this.endings.delete(id);
  }

  private dictation(id: string): Dictation {
    this.assertReady();
    const d = this.dictations.get(id);
    if (!d || d.ended) throw new VoiceError(404, L('这次语音输入已结束，请重新开始', 'This voice input has ended; please start again'));
    return d;
  }

  private sweepDictations(): void {
    const old = Date.now() - DICTATION_IDLE_MS;
    for (const [id, d] of this.dictations) if (d.lastSeen < old && !d.ended) this.dictations.delete(id);
    for (const [id, e] of this.endings) if (e.at && e.at < Date.now() - DICTATION_RESULT_MS) this.endings.delete(id);
    if (!this.dictations.size && !this.endings.size && this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  private assertReady(): void {
    if (this.status !== 'ready') {
      this.dictations.clear();
      this.endings.clear();
      throw new VoiceError(409, L('语音输入组件未安装', 'Voice input is not installed'));
    }
  }

  /** One recognition, after those queued before it. */
  private recognizeQueued(samples: Float32Array): Promise<string> {
    const job = this.queue.then(async () => (await this.loadRecognizer()).transcribe(samples));
    this.queue = job.catch(() => {});
    return job.finally(() => this.touchIdle());
  }

  async close(): Promise<void> {
    this.closed = true;
    this.dictations.clear();
    this.endings.clear();
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    await this.stopDownload();
    this.unload();
    if (this.publishTimer) clearTimeout(this.publishTimer);
    this.publishTimer = null;
  }

  // ---- model in memory ----

  private loadRecognizer(): Promise<Recognizer> {
    if (!this.recognizer) {
      const paths = { model: join(this.dir, this.spec.model), tokens: join(this.dir, this.spec.tokens), vad: this.spec.vad ? join(this.dir, this.spec.vad) : null };
      const loading = this.loader(paths);
      this.recognizer = loading;
      loading.catch((e) => {
        if (this.recognizer !== loading) return;
        this.recognizer = null;
        // A runtime or model that cannot be loaded: the microphone goes away and Settings shows why (Retry checks again).
        this.error = L('语音识别无法启动：{why}', 'Speech recognition could not start: {why}', { why: errorText(e) });
        this.setStatus('error');
      });
    }
    return this.recognizer.catch((e) => {
      throw new VoiceError(503, L('语音识别无法启动：{why}', 'Speech recognition could not start: {why}', { why: errorText(e) }));
    });
  }

  private touchIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.unload(), this.idleMs);
    this.idleTimer.unref?.();
  }

  /** Lets go of the model (its memory is freed with the native objects). */
  private unload(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.recognizer = null;
  }

  // ---- download ----

  private beginDownload(): void {
    if (this.downloading || this.closed) return;
    const abort = new AbortController();
    this.abort = abort;
    this.error = null;
    this.progress = { received: 0, total: this.totalBytes() };
    this.setStatus('downloading');
    const run = this.runDownload(abort.signal)
      .then(() => {
        if (abort.signal.aborted) return;
        this.progress = null;
        this.setStatus('ready');
      })
      .catch((e) => {
        if (abort.signal.aborted) return;
        this.error = e instanceof VoiceError ? e.notice : L('语音组件下载失败：{why}', 'Downloading the voice component failed: {why}', { why: errorText(e) });
        this.setStatus('error');
      })
      .finally(() => {
        if (this.abort === abort) this.abort = null;
        if (this.downloading === run) this.downloading = null;
      });
    this.downloading = run;
  }

  private async stopDownload(): Promise<void> {
    this.abort?.abort();
    await this.downloading?.catch(() => {});
  }

  private async runDownload(signal: AbortSignal): Promise<void> {
    mkdirSync(this.dir, { recursive: true });
    const total = this.totalBytes();
    let done = 0;
    for (const f of this.spec.files) {
      signal.throwIfAborted();
      const final = join(this.dir, f.name);
      if (this.fileVerified(f)) {
        done += f.bytes;
        continue;
      }
      // A complete file from before (state lost): kept if it checks out.
      if (existsSync(final)) {
        if (statSync(final).size === f.bytes && (await sha256File(final, signal)) === f.sha256) {
          this.markVerified(f, final);
          done += f.bytes;
          continue;
        }
        unlinkSync(final);
      }
      const part = `${final}.part`;
      await this.fetchVerified(f, part, signal, (got) => this.setProgress(done + got, total));
      renameSync(part, final);
      this.markVerified(f, final);
      done += f.bytes;
      this.setProgress(done, total);
    }
    // Each written whole under a temporary name and then moved into place: a file that is there is complete.
    try {
      const notice = join(this.dir, 'NOTICE.txt');
      writeFileSync(`${notice}.tmp`, this.spec.notice);
      renameSync(`${notice}.tmp`, notice);
      if (this.spec.licenseFile) {
        const license = join(this.dir, 'MODEL_LICENSE.txt');
        copyFileSync(this.spec.licenseFile, `${license}.tmp`);
        renameSync(`${license}.tmp`, license);
      }
    } catch (e) {
      throw new VoiceError(500, L('没能写入模型的署名和许可文件（可能正被其他程序占用），关闭后点重试：{why}', 'Could not write the model’s attribution and license files (another program may be using them); close it and click Retry: {why}', { why: errorText(e) }));
    }
  }

  /**
   * One file into `part`: each source in turn until one delivers the whole file with the pinned SHA-256. A source that
   * fails leaves what it delivered for the next to resume; a whole file that does not match (a bad mirror, or parts
   * from two sources that do not fit) is deleted and the next source starts over.
   */
  private async fetchVerified(f: VoiceFile, part: string, signal: AbortSignal, onBytes: (got: number) => void): Promise<void> {
    let lastError: unknown = new Error('no download source');
    for (const url of f.urls) {
      // A file that does not match after resuming may be wrong in the part from before (another source, an earlier
      // run): this source once more, from the start, before the next one.
      for (let fromStart = false; ; fromStart = true) {
        signal.throwIfAborted();
        let resumed = false;
        try {
          resumed = await this.fetchInto(url, f, part, signal, onBytes);
          if ((await sha256File(part, signal)) === f.sha256) return;
          unlinkSync(part);
          onBytes(0);
          lastError = new VoiceError(502, L('下载的 {file} 校验不符，已删除；请重试', 'The downloaded {file} did not match its checksum and was deleted; please retry', { file: f.name }));
        } catch (e) {
          if (signal.aborted) throw e;
          lastError = e;
          break;
        }
        if (!resumed || fromStart) break;
      }
    }
    throw lastError;
  }

  /** One source into `part`, resuming what is there. Returns whether bytes from before were kept. */
  private async fetchInto(url: string, f: VoiceFile, part: string, signal: AbortSignal, onBytes: (got: number) => void): Promise<boolean> {
    let have = existsSync(part) ? statSync(part).size : 0;
    if (have > f.bytes) {
      unlinkSync(part);
      have = 0;
    }
    if (have === f.bytes) return true;
    const res = await this.fetchImpl(url, { headers: have ? { range: `bytes=${have}-` } : {}, redirect: 'follow', signal });
    if (res.status === 416) {
      // The server has nothing past what we hold: that file starts over.
      unlinkSync(part);
      throw new Error('HTTP 416');
    }
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const append = have > 0 && res.status === 206;
    let got = append ? have : 0;
    onBytes(got);
    const count = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        got += chunk.length;
        if (got > f.bytes) return cb(new Error('more data than expected'));
        onBytes(got);
        cb(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), count, createWriteStream(part, { flags: append ? 'a' : 'w' }), { signal });
    if (got !== f.bytes) throw new Error('download incomplete');
    return append;
  }

  // ---- files and saved state ----

  private totalBytes(): number {
    return this.spec.files.reduce((n, f) => n + f.bytes, 0);
  }

  private fileVerified(f: VoiceFile): boolean {
    const v = this.saved.verified[f.name];
    if (!v) return false;
    try {
      const st = statSync(join(this.dir, f.name));
      return st.size === f.bytes && v.bytes === f.bytes && st.mtimeMs === v.mtimeMs;
    } catch {
      return false;
    }
  }

  /**
   * Every model file checked, and the attribution and the license text next to them with exactly their content
   * (missing, empty or different: written again, without downloading the model).
   */
  private filesReady(): boolean {
    if (!this.spec.files.every((f) => this.fileVerified(f))) return false;
    try {
      if (readFileSync(join(this.dir, 'NOTICE.txt'), 'utf8') !== this.spec.notice) return false;
      if (this.spec.licenseFile && !readFileSync(join(this.dir, 'MODEL_LICENSE.txt')).equals(readFileSync(this.spec.licenseFile))) return false;
      return true;
    } catch {
      return false;
    }
  }

  private markVerified(f: VoiceFile, path: string): void {
    this.saved.verified[f.name] = { bytes: f.bytes, mtimeMs: statSync(path).mtimeMs };
    this.writeSaved();
  }

  private readSaved(): { ok: boolean; saved: SavedState } {
    try {
      const raw = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<SavedState>;
      const verified: SavedState['verified'] = {};
      if (raw.verified && typeof raw.verified === 'object') {
        for (const [k, v] of Object.entries(raw.verified)) {
          if (v && typeof v.bytes === 'number' && typeof v.mtimeMs === 'number') verified[k] = { bytes: v.bytes, mtimeMs: v.mtimeMs };
        }
      }
      if (typeof raw.wanted !== 'boolean') throw new Error('no choice recorded');
      return { ok: true, saved: { wanted: raw.wanted, verified } };
    } catch {
      // Never written (the user has not chosen), or damaged: what the user chose is not known.
      return { ok: false, saved: { wanted: false, verified: {} } };
    }
  }

  /**
   * Written whole to a temporary file and moved into place, so a crash never leaves half a record. False when it could
   * not be written (read-only or full disk: the choice lasts until Core stops, the record before stays).
   */
  private writeSaved(): boolean {
    const tmp = `${this.stateFile}.tmp`;
    try {
      mkdirSync(this.root, { recursive: true });
      writeFileSync(tmp, JSON.stringify(this.saved));
      renameSync(tmp, this.stateFile);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * `1`: the user wants the component (it is downloaded after the start); `0`: not (anything there is removed).
   * Returns whether a choice was applied.
   */
  private applyChoice(file: string | null): boolean {
    if (!file) return false;
    let choice: string;
    try {
      choice = readFileSync(file, 'utf8').trim();
    } catch {
      return false;
    }
    const applied = choice === '1' || choice === '0';
    if (choice === '1') this.saved.wanted = true;
    else if (choice === '0') {
      this.saved.wanted = false;
      this.saved.verified = {};
    }
    // The installer's choice file goes only once the choice is on record (#17396): if it could not be written, the file
    // is read again at the next start instead of the choice being lost.
    if (applied && !this.writeSaved()) return applied;
    try {
      unlinkSync(file);
    } catch {
      // left behind: read again (with the same result) at the next start
    }
    return applied;
  }

  // ---- events ----

  private setStatus(status: VoiceStatus): void {
    this.status = status;
    this.publishNow();
  }

  private setProgress(received: number, total: number): void {
    this.progress = { received, total };
    const wait = PUBLISH_MS - (Date.now() - this.lastPublish);
    if (wait <= 0) this.publishNow();
    else this.publishTimer ??= setTimeout(() => this.publishNow(), wait);
  }

  private publishNow(): void {
    if (this.publishTimer) clearTimeout(this.publishTimer);
    this.publishTimer = null;
    this.lastPublish = Date.now();
    if (!this.closed) this.bus.publish({ type: 'voice.updated', voice: this.state() });
  }
}
