import { useContext, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api.ts';
import { useNoticeText, useT } from '../i18n.tsx';
import {
  canRecord,
  claimDraft,
  deliverDictation,
  DictationLost,
  joinSaid,
  onStopDictation,
  RecordingError,
  regionText,
  startDictation,
  transcriptSink,
  VoiceContext,
  type Dictation,
  type Region,
  type SendAfterDictation,
} from '../voice-input.ts';
import { Icon } from './Icon.tsx';

type Phase = 'idle' | 'starting' | 'listening' | 'finishing';

/**
 * The composer's microphone (docs/VOICE_INPUT_DESIGN.md §8, §12): shown only when the computer's voice component is
 * ready and this page can record. Click to dictate: the words appear in the draft while the user speaks (the text box
 * is read-only meanwhile), and the microphone pulses with the voice. Any way of stopping releases the microphone at
 * once and waits for the last words: clicking again or Esc leaves them in the draft; Enter, Ctrl+Enter or Send then
 * sends the message (not when the dictation failed, or the draft was changed meanwhile). When the chat is left while
 * dictating, the dictation ends and its last words go into that chat's draft if it is still as the dictation left it
 * (`deliverDictation`).
 */
export function VoiceButton(props: { roomId: string }) {
  const t = useT();
  const noticeText = useNoticeText();
  const voice = useContext(VoiceContext);
  const [phase, setPhase] = useState<Phase>('idle');
  const [note, setNote] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const dictation = useRef<Dictation | null>(null);
  /** Where the words go in the draft, and the draft as this dictation last left it. */
  const region = useRef<Region | null>(null);
  const expected = useRef('');
  const live = useRef(true);
  const roomId = props.roomId;
  const ready = voice?.status === 'ready' && canRecord();
  // Read after the microphone question: the component may have been removed while it was open.
  const readyNow = useRef(ready);
  readyNow.current = ready;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const iosWebApp = ios && (matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true);
  const denied = () => t(window.harnessDesktop && /Windows/.test(navigator.userAgent)
    ? 'voice.deniedDesktop'
    : iosWebApp ? 'voice.deniedIosApp' : ios ? 'voice.deniedIos' : 'voice.denied');

  const problem = (e: unknown): string =>
    e instanceof ApiError
      ? noticeText(e.notice, e.message)
      : e instanceof DictationLost
        ? t(e.kind === 'start' ? 'voice.lostStart' : 'voice.lostUpload')
        : e instanceof RecordingError
        ? e.kind === 'denied'
          ? denied()
          : e.kind === 'nodevice'
            ? t('voice.noDevice')
            : t('voice.failed', { why: e.message })
        : t('voice.failed', { why: e instanceof Error ? e.message : String(e) });

  /**
   * Puts the words into the draft, only while this composer is shown and only over what this dictation put there
   * (text changed by anything else stops it from writing; the rest is left out).
   */
  const show = (said: string) => {
    const r = region.current;
    if (!live.current || !r) return;
    const next = regionText(r, said);
    if (next.text === expected.current) return;
    if (transcriptSink(roomId)?.show(expected.current, next, !r.after)) {
      expected.current = next.text;
      return;
    }
    region.current = null;
    setNote(t('voice.edited'));
    void finishRef.current();
  };

  /**
   * The last words of a dictation this composer was left during: into the chat's draft (if it is still as the
   * dictation left it); and when Enter / Send was pressed for this dictation, the message goes to this chat once.
   */
  const deliverAfterSwitch = (r: Region, text: string, after: SendAfterDictation | undefined, owner: object) => {
    const next = regionText(r, text);
    const put = deliverDictation(roomId, expected.current, next, owner);
    if (!after) return;
    if (put) after.send(next.text, put === 'shown');
    else after.drop('edited');
  };
  /** The dictation that started last here (what claimDraft knows it by). */
  const owner = useRef<object>({});
  /** The dictation finishing now, and the send asked for it (Enter / Send pressed while listening or finishing). */
  const finishing = useRef<{ after?: SendAfterDictation } | null>(null);

  /** `completed`: the last words are in the draft (a send asked for meanwhile goes now; else it is dropped). */
  const release = (completed = false) => {
    region.current = null;
    transcriptSink(roomId)?.release(completed);
    button.current?.style.removeProperty('--voice-level');
  };

  const finish = async (after?: SendAfterDictation) => {
    const d = dictation.current;
    if (!d) {
      // Already finishing (stopped by the microphone or Esc): Enter / Send now asks this dictation to send.
      if (after && finishing.current) finishing.current.after ??= after;
      return;
    }
    dictation.current = null;
    const job: { after?: SendAfterDictation } = { after };
    finishing.current = job;
    setPhase('finishing');
    const r = region.current;
    const mine = owner.current;
    let completed = false;
    try {
      const text = await d.finish();
      if (live.current) {
        show(text);
        // Not when the draft was changed meanwhile (`show` gave up its place).
        completed = !!r && region.current === r;
        if (!text && r && expected.current === regionText(r, '').text) setNote(t('voice.empty'));
      } else if (r) deliverAfterSwitch(r, text, job.after, mine);
      else job.after?.drop('failed');
    } catch (e) {
      // What was shown stays in the draft.
      if (live.current) setNote(problem(e));
      else job.after?.drop('failed');
    } finally {
      if (finishing.current === job) finishing.current = null;
      if (live.current) {
        release(completed);
        setPhase('idle');
      }
    }
  };
  const finishRef = useRef(finish);
  finishRef.current = finish;

  const start = async () => {
    setNote(null);
    // This dictation owns the draft from now on (the last words of an earlier one no longer go in).
    owner.current = {};
    claimDraft(roomId, owner.current);
    region.current = transcriptSink(roomId)?.begin() ?? null;
    expected.current = region.current ? regionText(region.current, '').text : '';
    const d = startDictation({
      // Shown while the words have a place (until the dictation is released).
      onText: (settled, partial) => show(joinSaid(settled, partial)),
      onLevel: (level) => button.current?.style.setProperty('--voice-level', level.toFixed(2)),
      onStop: (why, error) => {
        if (live.current) setNote(why === 'limit' ? t('voice.limit') : t('voice.lost', { why: problem(error) }));
        void finishRef.current();
      },
    });
    dictation.current = d;
    setPhase('starting');
    try {
      await d.started;
    } catch (e) {
      // Stopped meanwhile: `finish` reports it.
      if (dictation.current !== d) return;
      dictation.current = null;
      if (!live.current) return;
      release();
      setPhase('idle');
      setNote(problem(e));
      return;
    }
    if (dictation.current !== d) return;
    // Gone, or the component was removed while the permission question was open: the microphone is released now.
    if (!live.current || !readyNow.current) {
      dictation.current = null;
      d.cancel();
      if (live.current) {
        release();
        setPhase('idle');
      }
      return;
    }
    setPhase('listening');
  };

  // Leaving the chat (this composer goes away) ends the dictation; its last words go into the chat's draft.
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      const d = dictation.current;
      const r = region.current;
      const mine = owner.current;
      dictation.current = null;
      // Already finishing (stopped just before the switch): `finish` delivers its words (and sends, if asked to).
      if (!d) return;
      if (!r) {
        d.cancel();
        return;
      }
      // Left while listening: nobody asked to send; the words only go into the draft.
      d.finish().then(
        (text) => deliverAfterSwitch(r, text, undefined, mine),
        () => {},
      );
    };
  }, [roomId]);

  // Enter, Ctrl+Enter and Send (through the composer) stop it and send once the last words are in; Esc only stops.
  // While finishing, Enter / Send still reach this dictation (its send waits for the last words).
  useEffect(() => {
    if (phase === 'idle') return;
    const off = onStopDictation(roomId, (after) => void finishRef.current(after));
    if (phase === 'finishing') return off;
    const onKey = (e: KeyboardEvent) => {
      const inComposer = e.target instanceof Element && !!e.target.closest('.composer');
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        void finishRef.current();
      } else if (e.key === 'Enter' && !e.shiftKey && !e.altKey && (inComposer || e.target === document.body)) {
        e.preventDefault();
        e.stopPropagation();
        const sink = transcriptSink(roomId);
        if (sink) sink.submit(e.ctrlKey || e.metaKey);
        else void finishRef.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      off();
      window.removeEventListener('keydown', onKey, true);
    };
  }, [phase, roomId]);

  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(null), 6000);
    return () => clearTimeout(timer);
  }, [note]);

  // The component was removed on the computer while dictating: stopped; what was shown stays in the draft.
  useEffect(() => {
    if (ready || !dictation.current) return;
    dictation.current.cancel();
    dictation.current = null;
    release();
    setPhase('idle');
  }, [ready]);

  if (!ready && phase === 'idle') return null;
  const busy = phase === 'finishing';
  const label = phase === 'listening' ? t('voice.listening') : phase === 'finishing' ? t('voice.finishing') : phase === 'starting' ? t('voice.starting') : t('voice.start');
  return (
    <span className="voice-wrap">
      {note && (
        <span className="voice-note" role="status">
          {note}
        </span>
      )}
      <button
        ref={button}
        type="button"
        className={phase === 'listening' || phase === 'starting' ? 'icon-btn voice-btn listening' : 'icon-btn voice-btn'}
        title={label}
        aria-label={label}
        aria-pressed={phase === 'listening' || phase === 'starting'}
        aria-busy={phase === 'starting' || busy}
        disabled={busy}
        onClick={() => void (phase === 'listening' || phase === 'starting' ? finish() : start())}
      >
        {busy ? <span className="spinner" aria-hidden="true" /> : <Icon name="mic" />}
      </button>
    </span>
  );
}
