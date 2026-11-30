import { createContext } from 'react';
import { VOICE_SAMPLE_RATE, type AttachmentInfo, type VoiceDictationStart, type VoiceState } from '../../shared/protocol.ts';
import { api, ApiError } from './api.ts';
import { loadComposerDraft, saveDraft } from './composer-logic.ts';
// A file of its own on the page's origin (an inlined data: URL is not a script source the page's CSP allows).
import captureWorkletUrl from './voice-capture-worklet.js?url&no-inline';

/**
 * Voice input on this page (docs/VOICE_INPUT_DESIGN.md): the microphone is asked for only when the user starts
 * dictating; the audio is converted here to 16 kHz mono PCM and sent to the computer a fraction of a second at a time,
 * and the words come back while the user speaks. They go into the draft; nothing is sent.
 */

/** The computer's voice component (null: not loaded yet, or a computer without voice input). */
export const VoiceContext = createContext<VoiceState | null>(null);

/**
 * Whether this page can record at all: browsers allow the microphone only on https or this computer's own address
 * (a phone reaching the computer over plain http on the LAN cannot), and need Web Audio with audio worklets.
 */
export function canRecord(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.isSecureContext === true &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof AudioContext !== 'undefined' &&
    typeof AudioWorkletNode !== 'undefined'
  );
}

export type RecordingProblem = 'denied' | 'nodevice' | 'failed';

export class RecordingError extends Error {
  readonly kind: RecordingProblem;
  constructor(kind: RecordingProblem, message: string) {
    super(message);
    this.kind = kind;
  }
}

/** Averages the channels and converts to 16-bit samples (clipped). */
export function mixToInt16(channels: Float32Array[], length: number): Int16Array {
  const out = new Int16Array(length);
  const k = channels.length || 1;
  for (let i = 0; i < length; i++) {
    let s = 0;
    for (const c of channels) s += c[i] ?? 0;
    s /= k;
    out[i] = Math.round(Math.max(-1, Math.min(1, s)) * 0x7fff);
  }
  return out;
}

/**
 * The microphone's rate (48 or 44.1 kHz, as the device runs) → 16 kHz, block by block: each output sample is the
 * average of the input around its position (enough of a low-pass for speech), with no seams between blocks.
 */
export class Downsampler {
  private readonly ratio: number;
  private carry: Float32Array = new Float32Array(0);
  /** Position of the next output sample in `carry` + the next block. */
  private pos = 0;

  constructor(from: number, to = VOICE_SAMPLE_RATE) {
    this.ratio = from / to;
  }

  push(block: Float32Array): Int16Array {
    const src = new Float32Array(this.carry.length + block.length);
    src.set(this.carry);
    src.set(block, this.carry.length);
    const half = Math.max(0.5, this.ratio / 2);
    const out: number[] = [];
    while (this.pos + half <= src.length) {
      const a = Math.max(0, Math.floor(this.pos - half + 0.5));
      const b = Math.min(src.length, Math.max(a + 1, Math.floor(this.pos + half + 0.5)));
      let s = 0;
      for (let i = a; i < b; i++) s += src[i]!;
      out.push(s / (b - a));
      this.pos += this.ratio;
    }
    const keep = Math.max(0, Math.min(src.length, Math.floor(this.pos - half)));
    this.carry = src.slice(keep);
    this.pos -= keep;
    return mixToInt16([Float32Array.from(out)], out.length);
  }
}

/** Puts recognized pieces together (as the computer does): a Latin word or number after Latin text gets a space. */
export function joinSaid(a: string, b: string): string {
  if (!a || !b) return a + b;
  return /[\p{Script=Latin}\d.,!?;:)]$/u.test(a) && /^[\p{Script=Latin}\d(]/u.test(b) ? `${a} ${b}` : a + b;
}

/**
 * Puts recognized text into the draft at the selection, with a space where it would otherwise run into a Latin
 * word or number on either side (Chinese text needs none). Returns the new text and where the caret goes.
 */
export function insertTranscript(text: string, start: number, end: number, insert: string): { text: string; caret: number } {
  const before = text.slice(0, start);
  const after = text.slice(end);
  if (!insert) return { text: before + after, caret: before.length };
  const word = /[A-Za-z0-9]/;
  const lead = before && !/\s$/.test(before) && (word.test(before.slice(-1)) || word.test(insert[0] ?? '')) ? ' ' : '';
  const trail = after && !/^\s/.test(after) && (word.test(after[0]!) || word.test(insert.slice(-1))) ? ' ' : '';
  const next = before + lead + insert + trail + after;
  return { text: next, caret: before.length + lead.length + insert.length + trail.length };
}

/** Where dictated words go: the draft's text before, in and after the selection when dictation started. */
export interface Region {
  before: string;
  selected: string;
  after: string;
}

/**
 * The draft with these dictated words in their place. The selection is replaced only by words: with none (yet, or
 * nothing was recognized) the draft is as it was.
 */
export function regionText(r: Region, said: string): { text: string; caret: number } {
  if (!said) return { text: r.before + r.selected + r.after, caret: r.before.length + r.selected.length };
  return insertTranscript(r.before + r.after, r.before.length, r.before.length, said);
}

/** What a shown composer does for dictation. */
export interface TranscriptSink {
  /** Dictation starts at the selection; the text box is held (read-only) until `release`. */
  begin(): Region;
  /**
   * Shows `next` if the text box still holds `was` (what the dictation put there last; also when this composer came
   * back after a chat switch). False: the text was changed meanwhile, and stays as it is.
   */
  show(was: string, next: { text: string; caret: number }, atEnd: boolean): boolean;
  /** Enter / Ctrl+Enter while dictating: stop, and send once the last words are in. */
  submit(steer: boolean): void;
  /** Dictation ended; `completed`: its last words are in the draft (a send asked for meanwhile goes now). */
  release(completed: boolean): void;
  /**
   * A message was sent for this chat from elsewhere (an earlier composer, whose dictation's last words came after the
   * chat was left): what went with it is taken out of this draft (the text if the box still holds it, those quotes, the
   * workflow if it is still the one sent, those files); what was added since stays.
   */
  clearSent(sent: SentParts): void;
  /** Files a send could not take go back into the draft. */
  adopt(files: AttachmentInfo[]): void;
  /**
   * Enter / Send was pressed in an earlier composer of this chat, whose dictation's last words are now in this one:
   * this composer sends, if its whole draft is still what it was then (`asked.what`); `files` are that draft's.
   */
  sendDictated(asked: DictatedSend, files: AttachmentInfo[]): void;
}

/** What a message took with it from the draft. */
export interface SentParts {
  text: string;
  /** The quotes as sent (one edited since, in its text or note, is no longer this one). */
  quotes: { id: string; text: string; note: string }[];
  /** The workflow as sent (`workflowKey`; null: none). */
  workflow: string | null;
  /** Identifies the submitted revision when a proposal editor has been remounted. */
  proposal?: { messageId: string; clientMessageId: string };
  fileIds: string[];
}

/** A workflow draft by what is sent of it: template, steps and who does each (not its message key). */
export function workflowKey(w: { template: { id: string }; def: unknown; bindings: unknown }): string {
  return JSON.stringify([w.template.id, w.def, w.bindings]);
}

/**
 * Per chat: files the user took out of its draft (in any composer of it). A send still waiting for its last words or
 * its receipt neither sends them nor puts them back, whichever of several waiting sends held them. Kept for the page's
 * life: an upload gets a new id, so a file taken out never belongs in the draft again.
 */
const withdrawn = new Map<string, Set<string>>();

export function withdrawFile(roomId: string, id: string): void {
  const set = withdrawn.get(roomId) ?? new Set<string>();
  set.add(id);
  withdrawn.set(roomId, set);
}

/** These files without the ones the user took out of the chat's draft. */
export function stillWanted<T extends { id: string }>(roomId: string, files: T[]): T[] {
  const set = withdrawn.get(roomId);
  return set ? files.filter((f) => !set.has(f.id)) : files;
}

/** A send asked for while dictating: Ctrl+Enter (`steer`), and all that went with the text then (`what`). */
export interface DictatedSend {
  steer: boolean;
  what: string;
}

/** Per chat: how many times a composer of it has been shown (a composer that went away compares). */
const composerShows = new Map<string, number>();

export function composerShown(roomId: string): number {
  const n = (composerShows.get(roomId) ?? 0) + 1;
  composerShows.set(roomId, n);
  return n;
}

export function composerShowsOf(roomId: string): number {
  return composerShows.get(roomId) ?? 0;
}

/**
 * Per chat: the dictation that last started in its draft. The last words of an earlier one are not put in, even if
 * the draft happens to read the same as it left it.
 */
const draftOwners = new Map<string, object>();

export function claimDraft(roomId: string, dictation: object): void {
  draftOwners.set(roomId, dictation);
}

/** Per chat: its shown composer. */
const sinks = new Map<string, TranscriptSink>();

/** The composer of `roomId` takes dictated text while it is shown; returns the unregister function. */
export function registerTranscriptSink(roomId: string, sink: TranscriptSink): () => void {
  sinks.set(roomId, sink);
  return () => {
    if (sinks.get(roomId) === sink) sinks.delete(roomId);
  };
}

export function transcriptSink(roomId: string): TranscriptSink | null {
  return sinks.get(roomId) ?? null;
}

/**
 * The last words of a dictation whose composer went away (the user switched chats): they replace `was` (the draft as
 * the dictation left it), in the chat's composer if it is shown again, else in its saved draft; if the user has
 * changed the draft meanwhile, it stays as it is. Quotes, attachments and a workflow in the draft are kept.
 */
export function deliverDictation(roomId: string, was: string, next: { text: string; caret: number }, dictation?: object): 'shown' | 'saved' | null {
  // A later dictation started in this draft: it is no longer this one's.
  if (dictation && draftOwners.get(roomId) !== dictation) return null;
  const sink = sinks.get(roomId);
  if (sink) return sink.show(was, next, false) ? 'shown' : null;
  const draft = loadComposerDraft(roomId);
  if (draft.text !== was) return null;
  if (next.text === was) return 'saved';
  if (draft.workflow !== undefined || draft.attachments || draft.quotes) {
    saveDraft(roomId, next.text, draft.workflow ?? null, { attachments: draft.attachments ?? [], quotes: draft.quotes ?? [] });
  } else saveDraft(roomId, next.text);
  return 'saved';
}

/**
 * Enter / Send pressed while a dictation was running or finishing, bound to that dictation: when its composer has gone
 * away before the last words came (the user switched chats), the dictation calls `send` with the whole draft text once
 * its words are in the chat's draft (`shown`: in a composer of that chat shown again), or `drop` when they could not
 * be put in (`edited`: the draft was changed meanwhile) or the dictation failed.
 */
export interface SendAfterDictation {
  send(text: string, shown: boolean): void;
  drop(why: 'edited' | 'failed'): void;
}

/** Per chat: files a send after a chat switch could not take, for its composer to take back when shown. */
const returnedFiles = new Map<string, AttachmentInfo[]>();

/** Puts files back into the chat's draft: into its composer if shown, else when it is shown next. */
export function returnFiles(roomId: string, all: AttachmentInfo[]): void {
  const files = stillWanted(roomId, all);
  if (!files.length) return;
  const sink = sinks.get(roomId);
  if (sink) sink.adopt(files);
  else returnedFiles.set(roomId, [...(returnedFiles.get(roomId) ?? []), ...files]);
}

export function takeReturnedFiles(roomId: string): AttachmentInfo[] {
  const files = returnedFiles.get(roomId) ?? [];
  returnedFiles.delete(roomId);
  return files;
}

/** The dictation could not finish: the computer did not answer it opening (`start`), or did not get all the audio. */
export class DictationLost extends Error {
  readonly kind: 'start' | 'upload';
  constructor(kind: 'start' | 'upload') {
    super(kind === 'start' ? 'the computer did not open the voice input' : 'the last of the recording did not reach the computer');
    this.kind = kind;
  }
}

/**
 * Per chat: how its running (or finishing) dictation is stopped. Enter, Ctrl+Enter and Send stop it and hand it what
 * to do should its composer go away before the last words come.
 */
const stoppers = new Map<string, (after?: SendAfterDictation) => void>();

export function onStopDictation(roomId: string, stop: (after?: SendAfterDictation) => void): () => void {
  stoppers.set(roomId, stop);
  return () => {
    if (stoppers.get(roomId) === stop) stoppers.delete(roomId);
  };
}

/** Stops the chat's dictation (its last words still come); false when none is running or finishing. */
export function stopDictation(roomId: string, after?: SendAfterDictation): boolean {
  const stop = stoppers.get(roomId);
  stop?.(after);
  return !!stop;
}

export interface DictationEvents {
  /** The words so far: settled (up to the last pause) and partial (being said now; may still change). */
  onText(settled: string, partial: string): void;
  /** Loudness of the last ~40 ms, 0…1 (for the microphone's animation). */
  onLevel(level: number): void;
  /** It cannot go on: the length limit was reached, or the computer stopped taking audio. The caller finishes it. */
  onStop(why: 'limit' | 'lost', error?: unknown): void;
}

export interface Dictation {
  /** The microphone and the computer are both ready (rejects when either cannot start). */
  started: Promise<void>;
  /**
   * Stops: the microphone is released at once (also while it is still starting); then the rest of the audio is sent
   * and the last words are waited for. Returns the whole text ('' when nothing was recorded).
   */
  finish(): Promise<string>;
  /** Stops and drops it on the computer. */
  cancel(): void;
}

/** Audio sent per request at most (after a stall the rest follows in the next ones). */
const SEND_MAX = 10 * VOICE_SAMPLE_RATE;
const SEND_EVERY_MS = 250;
/** Requests that fail for this long (the computer cannot be reached) end the dictation. */
const LOST_AFTER_MS = 20_000;
const RETRY_MS = 300;
/** An audio request with no answer after this long is given up and sent again (the computer skips what it has). */
const AUDIO_WAIT_MS = 8_000;
/**
 * An end request with no answer after this long is sent again: the computer answers the same request from where it
 * is (still working out the last words, or done). It keeps trying as long as each try is only slow, up to END_MAX_MS.
 */
const END_WAIT_MS = 10_000;
const END_MAX_MS = 90_000;
/** Opening a dictation: each try given up after this long, all of them after LOST_AFTER_MS. */
const START_WAIT_MS = 10_000;
/** Stopped before the computer answered "open": waited for this much longer, then the recording is given up. */
const START_AFTER_STOP_MS = 3_000;

/** A failure worth trying again: no answer (in time), or the computer briefly not reachable (remote access). */
function transient(e: unknown): boolean {
  if (e instanceof TypeError) return true;
  if (e instanceof DOMException && (e.name === 'AbortError' || e.name === 'TimeoutError')) return true;
  return e instanceof ApiError && (e.status === 502 || e.status === 503 || e.status === 504);
}

/** `call` with a signal that gives up after `waitMs`. */
function timed<T>(call: (signal: AbortSignal) => Promise<T>, waitMs: number): Promise<T> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new DOMException('no answer in time', 'TimeoutError')), waitMs);
  return call(abort.signal).finally(() => clearTimeout(timer));
}

/**
 * `call` (each try given up after `waitMs`) again while it fails transiently: unreachable for LOST_AFTER_MS, or
 * without an answer for `maxMs`, and it fails.
 */
async function retried<T>(call: (signal: AbortSignal) => Promise<T>, waitMs: number, maxMs: number): Promise<T> {
  const since = Date.now();
  let failing = 0;
  for (;;) {
    try {
      return await timed(call, waitMs);
    } catch (e) {
      if (!transient(e)) throw e;
      const slow = e instanceof DOMException;
      failing = slow ? 0 : failing || Date.now();
      if ((failing && Date.now() - failing > LOST_AFTER_MS) || Date.now() - since > maxMs) throw e;
      if (!slow) await new Promise((r) => setTimeout(r, RETRY_MS));
    }
  }
}

/**
 * Starts dictating (the first time, the browser or the desktop app asks for the microphone). The computer is asked to
 * open a dictation at the same time; audio recorded before it answers is kept and sent then.
 */
export function startDictation(events: DictationEvents): Dictation {
  // Not left waiting forever: a computer that does not answer in time is given up (an extra dictation a retry may have
  // opened there is dropped after a minute without audio).
  const opening = retried((signal) => api.startDictation(signal), START_WAIT_MS, LOST_AFTER_MS);
  opening.catch(() => {});
  let stopping = false;
  let cancelled = false;
  let stream: MediaStream | null = null;
  let ctx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let node: AudioWorkletNode | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  // Recorded, not yet acknowledged by the computer: blocks of 16 kHz samples from sample `sent` on.
  const pending: Int16Array[] = [];
  let pendingLen = 0;
  let sent = 0;
  let recorded = 0;
  let maxSamples = Infinity;
  let stopped = false;
  let session: VoiceDictationStart | null = null;
  const stop = (why: 'limit' | 'lost', error?: unknown) => {
    if (stopped) return;
    stopped = true;
    events.onStop(why, error);
  };

  /** The microphone off: nothing more is recorded from here on (what was recorded is still sent). */
  const close = () => {
    if (timer) clearInterval(timer);
    timer = null;
    if (node) node.port.onmessage = null;
    try {
      source?.disconnect();
      node?.disconnect();
    } catch {
      // already disconnected
    }
    stream?.getTracks().forEach((track) => track.stop());
    void ctx?.close().catch(() => {});
    source = node = null;
    ctx = null;
  };
  const drop = () => void opening.then((s) => api.cancelDictation(s.id)).catch(() => {});

  let inflight: Promise<void> | null = null;
  let failingSince = 0;
  let fatal: unknown = null;
  /** Sends what is pending (up to SEND_MAX); a transient failure leaves it for the next try. */
  const send = (): Promise<void> => {
    if (inflight) return inflight;
    if (!pendingLen || fatal || !session) return Promise.resolve();
    const id = session.id;
    const n = Math.min(pendingLen, SEND_MAX);
    const chunk = new Int16Array(n);
    let o = 0;
    for (const p of pending) {
      if (o >= n) break;
      const part = p.subarray(0, n - o);
      chunk.set(part, o);
      o += part.length;
    }
    // A request left without an answer counts as failed after AUDIO_WAIT_MS, so the next one can go.
    inflight = timed((signal) => api.dictationAudio(id, sent, chunk, signal), AUDIO_WAIT_MS)
      .then(
        (st) => {
          failingSince = 0;
          // Drop what the computer has now.
          let done = Math.min(pendingLen, Math.max(0, st.received - sent));
          sent += done;
          pendingLen -= done;
          while (done > 0 && pending.length) {
            const first = pending[0]!;
            if (first.length <= done) {
              pending.shift();
              done -= first.length;
            } else {
              pending[0] = first.subarray(done);
              done = 0;
            }
          }
          if (!cancelled) events.onText(st.text, st.partial);
        },
        (e) => {
          if (!transient(e)) {
            fatal = e;
            stop('lost', e);
            return;
          }
          failingSince ||= Date.now();
          if (Date.now() - failingSince > LOST_AFTER_MS) {
            fatal = e;
            stop('lost', e);
          }
        },
      )
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };

  const started = (async () => {
    let media: MediaStream;
    try {
      media = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    } catch (e) {
      drop();
      const name = e instanceof DOMException ? e.name : '';
      const kind: RecordingProblem = name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : name === 'NotFoundError' || name === 'OverconstrainedError' ? 'nodevice' : 'failed';
      throw new RecordingError(kind, e instanceof Error ? e.message : String(e));
    }
    stream = media;
    /** Stopped while starting (the microphone question, loading the capture): released before anything is recorded. */
    const stoppedEarly = () => {
      if (!stopping && !cancelled) return false;
      close();
      drop();
      return true;
    };
    if (stoppedEarly()) return;
    try {
      const audio = new AudioContext();
      ctx = audio;
      await audio.audioWorklet.addModule(captureWorkletUrl);
      if (stoppedEarly()) return;
      const src = audio.createMediaStreamSource(media);
      const worklet = new AudioWorkletNode(audio, 'ht-voice-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      source = src;
      node = worklet;
      src.connect(worklet);
      // Pulled by the output (which stays silent: the processor writes nothing to it).
      worklet.connect(audio.destination);
      await audio.resume();
      if (stoppedEarly()) return;
      const down = new Downsampler(audio.sampleRate);
      worklet.port.onmessage = (ev: MessageEvent<{ samples: Float32Array; level: number }>) => {
        events.onLevel(Math.min(1, ev.data.level * 6));
        const pcm = down.push(ev.data.samples);
        if (!pcm.length) return;
        const room = maxSamples - recorded;
        const take = room < pcm.length ? pcm.subarray(0, Math.max(0, room)) : pcm;
        if (take.length) {
          pending.push(take);
          pendingLen += take.length;
          recorded += take.length;
        }
        if (recorded >= maxSamples) stop('limit');
      };
    } catch (e) {
      close();
      drop();
      throw new RecordingError('failed', e instanceof Error ? e.message : String(e));
    }
    // The track ends by itself when the device goes away (unplugged, taken by another app in exclusive mode).
    media.getAudioTracks()[0]?.addEventListener('ended', () => stop('lost', new RecordingError('nodevice', 'the microphone stopped')));
    try {
      session = await opening;
    } catch (e) {
      close();
      throw transient(e) ? new DictationLost('start') : e;
    }
    maxSamples = session.maxSeconds * VOICE_SAMPLE_RATE;
    if (cancelled) {
      void api.cancelDictation(session.id).catch(() => {});
      return;
    }
    if (!stopping) timer = setInterval(() => void send(), SEND_EVERY_MS);
  })();
  started.catch(() => {});

  let finishing: Promise<string> | null = null;
  return {
    started,
    finish() {
      finishing ??= (async () => {
        stopping = true;
        close();
        // The microphone question is still open: nothing was recorded, so nothing to wait for (if the microphone is
        // allowed later, it is released at once and the computer's dictation dropped).
        if (!stream) return '';
        if (!session) {
          // The computer has not answered "open" yet: a little longer, then the recording is given up.
          const answered = await Promise.race([
            started.then(() => true, () => true),
            new Promise<boolean>((r) => setTimeout(() => r(false), START_AFTER_STOP_MS)),
          ]);
          if (!answered) {
            cancelled = true;
            drop();
            throw new DictationLost('start');
          }
        }
        await started;
        if (!session || cancelled) return '';
        const id = session.id;
        // The rest of the audio, then the last words.
        while (pendingLen > 0 && !fatal) {
          const before = pendingLen;
          await send();
          if (pendingLen === before && !fatal) await new Promise((r) => setTimeout(r, RETRY_MS));
          if (failingSince && Date.now() - failingSince > LOST_AFTER_MS) break;
        }
        if (fatal) throw fatal;
        // Part of the recording never reached the computer: its words would be missing, so nothing is made of it.
        if (pendingLen > 0) {
          void api.cancelDictation(id).catch(() => {});
          throw new DictationLost('upload');
        }
        if (!sent) {
          void api.cancelDictation(id).catch(() => {});
          return '';
        }
        // Sent again if its answer is lost or does not come: the computer keeps the answer (also while it works it out).
        return (await retried((signal) => api.endDictation(id, signal), END_WAIT_MS, END_MAX_MS)).text;
      })();
      return finishing;
    },
    cancel() {
      cancelled = true;
      stopped = true;
      close();
      if (session) void api.cancelDictation(session.id).catch(() => {});
    },
  };
}

/** m:ss */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
