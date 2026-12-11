import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TimelineWindow, mediaTime, positionLabel, selectedRange } from '../src/media/time.mjs';
import { pcmReadPlan, waveformBins } from '../src/media/waveform.mjs';
import { parseVTT, serializeVTT } from '../src/transcript/vtt.mjs';
import { EditLedger } from '../src/transcript/edits.mjs';
import { wavHeader } from '../src/server/pcm.mjs';
import { readWaveHeader } from '../src/handoff/receive.mjs';
import { summarizeTrace } from '../src/bench/trace.mjs';
import { parseByteRange } from '../src/server/ranges.mjs';
import { MediaSession } from '../src/media/session.mjs';
import { ListenLog } from '../src/bench/listen-log.mjs';

function fakeAudio() {
  const listeners = new Map();
  const ranges = { length: 0, start: () => 0, end: () => 0 };
  return {
    currentTime: 0,
    duration: 156,
    paused: true,
    seeking: false,
    readyState: 4,
    networkState: 2,
    playbackRate: 1,
    buffered: ranges,
    seekable: ranges,
    textTracks: [],
    pause() { this.paused = true; },
    play() { this.paused = false; return Promise.resolve(); },
    load() {},
    addEventListener(name, fn) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
    emit(name) {
      for (const fn of listeners.get(name) ?? []) fn();
    },
    querySelectorAll() { return []; }
  };
}

function seekThenArrive(session, audio, target, landed) {
  session.seek(target, 'chapter');
  audio.currentTime = landed;
  audio.emit('seeked');
}

test('a settled seek logs only the accepted landing', () => {
  const audio = fakeAudio();
  const session = new MediaSession(audio, 'unit');
  session.connect({ id: 'north-master', duration: 156 }, 'direct', false);
  const log = new ListenLog(session);
  seekThenArrive(session, audio, 31.69, 31.7);
  const rows = log.current();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].target, 31.69);
  assert.equal(rows[0].landed, 31.7);
  assert.equal(rows[0].label, '远点已核听');
});

test('jumping again before arrival retires the abandoned target', () => {
  const audio = fakeAudio();
  const session = new MediaSession(audio, 'unit');
  session.connect({ id: 'north-master', duration: 156 }, 'direct', false);
  const log = new ListenLog(session);
  // Request「桌上贴标」, then immediately「交班钟」 before the first seek lands.
  session.seek(31.69, 'chapter');
  const second = session.seek(116.72, 'chapter');
  assert.equal(session.intent.id, second.id);
  // A late arrival at the abandoned label target must not settle or log it.
  audio.currentTime = 31.69;
  audio.seeking = true;            // the current seek is still in flight
  audio.emit('seeked');
  assert.equal(session.intent?.id, second.id, 'stale arrival must not clear the current intent');
  assert.equal(log.current().length, 0, 'abandoned target never becomes evidence');
  // The actual arrival at the shift-clock target settles and logs once.
  audio.seeking = false;
  audio.currentTime = 116.75;
  audio.emit('seeked');
  const rows = log.current();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].target, 116.72);
  assert.equal(rows[0].landed, 116.75);
});

test('late arrival feedback cannot pull the displayed clock backwards', () => {
  const audio = fakeAudio();
  const session = new MediaSession(audio, 'unit');
  session.connect({ id: 'north-master', duration: 156 }, 'direct', false);
  const log = new ListenLog(session);
  session.seek(31.69, 'chapter');
  session.seek(116.72, 'chapter');
  audio.currentTime = 31.69;
  audio.seeking = true;            // the second seek is still in flight
  audio.emit('seeked');            // late, abandoned feedback
  assert.equal(session.displayTime(), 116.72, 'clock keeps showing the current target');
  assert.equal(log.current().length, 0);
  audio.seeking = false;
  audio.currentTime = 116.72;
  audio.emit('seeked');
  assert.equal(session.displayTime(), 116.72);
  assert.equal(log.current().length, 1);
});

test('an unreached target is reported but never logged', () => {
  const audio = fakeAudio();
  const session = new MediaSession(audio, 'unit');
  session.connect({ id: 'north-master', duration: 156 }, 'direct', false);
  const log = new ListenLog(session);
  session.seek(116.72, 'chapter');
  audio.currentTime = 90;          // stalled short of the target
  audio.emit('seeked');
  assert.equal(log.current().length, 0, 'unreached target must not become a sample');
  assert.equal(session.seekStatus().state, 'unreached');
  assert.equal(session.seekStatus().target, 116.72);
  assert.equal(session.seekStatus().landed, 90);
});

test('a late arrival after seeking stops reports unreached, never logs', () => {
  const audio = fakeAudio();
  const session = new MediaSession(audio, 'unit');
  session.connect({ id: 'north-master', duration: 156 }, 'direct', false);
  const log = new ListenLog(session);
  session.seek(31.69, 'chapter');
  session.seek(116.72, 'chapter');
  // The browser stops seeking and reports the abandoned label target: the
  // shift-clock target was never reached. This must not become evidence.
  audio.currentTime = 31.69;
  audio.seeking = false;
  audio.emit('seeked');
  assert.equal(log.current().length, 0);
  assert.equal(session.seekStatus().state, 'unreached');
  assert.equal(session.seekStatus().target, 116.72);
  assert.equal(session.seekStatus().landed, 31.69);
});

test('a line switch retires prior checkpoints from the log', () => {
  const audio = fakeAudio();
  const session = new MediaSession(audio, 'unit');
  const recording = { id: 'north-master', duration: 156 };
  session.connect(recording, 'narrow', false);
  const log = new ListenLog(session);
  seekThenArrive(session, audio, 31.69, 31.69);
  assert.equal(log.current().length, 1);
  session.connect(recording, 'direct', true);
  assert.equal(log.current().length, 0, '旧线路的核样不得冒作当前线路的凭据');
});

test('trace summary ignores seeks withdrawn before arrival', () => {
  const timing = summarizeTrace([
    { name: 'intent', ms: 3, seekId: 1, position: 31.69 },
    { name: 'intent', ms: 9, seekId: 2, position: 116.72 },
    { name: 'withdrawn', ms: 10, seekId: 1 },
    { name: 'settled', ms: 53, seekId: 2 }
  ]);
  assert.equal(timing.seekTotal, 44);
  assert.equal(timing.pendingSeeks, 0);
});

test('an audition superseded before its in-point is not a checkpoint', () => {
  const audio = fakeAudio();
  const session = new MediaSession(audio, 'unit');
  session.connect({ id: 'north-master', duration: 156 }, 'direct', false);
  const log = new ListenLog(session);
  session.listen({ start: 31, end: 33 });
  assert.equal(log.current().length, 1, 'the trial opens a provisional row while it plays');
  // Before the trial reaches its in-point, the operator jumps to the shift clock.
  session.seek(116.72, 'chapter');
  audio.currentTime = 116.75;
  audio.emit('seeked');
  const rows = log.current();
  assert.equal(rows.length, 1, 'only the arrived chapter jump remains');
  assert.equal(rows[0].type, 'position');
  assert.equal(rows[0].landed, 116.75);
});

test('a settled audition is retained as a range sample', () => {
  const audio = fakeAudio();
  const session = new MediaSession(audio, 'unit');
  session.connect({ id: 'north-master', duration: 156 }, 'direct', false);
  const log = new ListenLog(session);
  session.listen({ start: 31, end: 33 });
  audio.currentTime = 31;
  audio.emit('seeked');
  audio.currentTime = 33;
  audio.emit('timeupdate');
  const rows = log.current();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'selection');
  assert.equal(rows[0].settled, true);
  assert.equal(rows[0].landed, 33);
});


test('archive clocks and selection bounds', () => {
  assert.equal(mediaTime('01:02.50'), 62.5);
  assert.equal(positionLabel(59.999), '01:00.00');
  assert.deepEqual(selectedRange('01:02.5', '120', 84), { start: 62.5, end: 84 });
  assert.equal(selectedRange('9', '8', 14), null);
});

test('timeline zoom remains within the recording', () => {
  const window = new TimelineWindow(156);
  window.resize(8, 155);
  assert.equal(window.start, 148);
  assert.equal(window.atFraction(1.5), 156);
  window.pan(-0.5);
  assert.equal(window.start, 144);
  assert.deepEqual(window.ticks(), [144, 145, 146, 147, 148, 149, 150, 151, 152]);
});

test('PCM byte ranges and WAV frame counts agree', () => {
  const plan = pcmReadPlan(2, 2.75, 20, 48000);
  assert.equal(plan.byteEnd - plan.byteStart + 1, 72000);
  assert.equal(plan.frames, 36000);
  const header = new Uint8Array(wavHeader(plan.frames));
  assert.equal(readWaveHeader(header.buffer, 72044).duration, 0.75);
  const bins = waveformBins([-80, 32767, 0, -1000], 2);
  assert.equal(bins[0].to, 2);
  assert.ok(bins[0].rms > bins[1].rms);
});

test('subtitle serialization and basic voice metadata', () => {
  const cues = [{ id: 'a', start: 2, end: 3.225, speaker: '周', text: '馆藏交接' }];
  assert.deepEqual(parseVTT(serializeVTT(cues)), { cues, diagnostics: [] });
});

test('saved text survives a fresh ledger', () => {
  const items = new Map();
  const storage = {
    getItem: (key) => items.get(key),
    setItem: (key, value) => items.set(key, value)
  };
  const recording = { id: 'north-master', volume: 'north' };
  const editor = new EditLedger(storage);
  editor.connect(recording);
  assert.equal(editor.save('gate', 'zh', '  北门值守  '), true);
  const restored = new EditLedger(storage);
  restored.connect(recording);
  assert.equal(restored.textFor('gate', 'zh'), '北门值守');
  restored.drop('gate', 'zh');
  assert.equal(restored.forCurrent().length, 0);
});

test('complete seek and playing events yield timing durations', () => {
  const timing = summarizeTrace([
    { name: 'intent', ms: 3, seekId: 4, position: 61 },
    { name: 'settled', ms: 53, seekId: 4 },
    { name: 'waiting', ms: 71 },
    { name: 'playing', ms: 209 }
  ]);
  assert.equal(timing.seekTotal, 50);
  assert.equal(timing.worstWait, 138);
  assert.equal(timing.pendingSeeks, 0);
});

test('single, open ended and suffix HTTP ranges', () => {
  assert.deepEqual(parseByteRange('bytes=44-59', 100), { start: 44, end: 59, partial: true });
  assert.deepEqual(parseByteRange('bytes=88-', 100), { start: 88, end: 99, partial: true });
  assert.deepEqual(parseByteRange('bytes=-25', 100), { start: 75, end: 99, partial: true });
  assert.equal(parseByteRange('bytes=101-130', 100), null);
});
