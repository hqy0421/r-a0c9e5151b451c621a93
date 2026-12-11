import { clamp, continuousEnd, readTimeRanges } from './time.mjs';

const events = [
  'loadstart', 'loadedmetadata', 'loadeddata', 'durationchange', 'progress',
  'canplay', 'play', 'playing', 'pause', 'waiting', 'stalled',
  'seeking', 'seeked', 'timeupdate', 'ended', 'emptied', 'error', 'ratechange'
];

// A seek request is only settled when the browser arrives within this distance
// of the requested target. Anything else is a late arrival for an older target.
const LANDING_TOLERANCE = 0.25;
const ABANDONED_HISTORY = 8;

export class MediaSession extends EventTarget {
  constructor(element, sessionId) {
    super();
    this.element = element;
    this.sessionId = sessionId;
    this.recording = null;
    this.profile = 'narrow';
    this.mediaRevision = 0;
    this.intent = null;
    this.intentNumber = 0;
    this.resumeAt = null;
    this.audition = null;
    this.playError = '';
    this.position = 0;
    this.landing = null;
    this.unreached = null;
    this.lastStale = null;
    this.abandoned = [];
    for (const event of events) element.addEventListener(event, () => this.onNative(event));
  }

  url(recording = this.recording, profile = this.profile, use = 'native') {
    const query = new URLSearchParams({ session: this.sessionId, line: profile, use });
    return `/media/${recording.id}.wav?${query}`;
  }

  entry(input, detail) {
    this.dispatchEvent(new CustomEvent(input, { detail }));
  }

  connect(recording, profile, retain = false) {
    const previous = this.recording;
    this.resumeAt = retain ? this.element.currentTime : null;
    this.recording = recording;
    this.profile = profile;
    this.mediaRevision++;
    this.intent = null;
    this.audition = null;
    this.playError = '';
    this.position = 0;
    this.landing = null;
    this.unreached = null;
    this.lastStale = null;
    this.abandoned = [];
    this.element.pause();
    this.element.src = this.url();
    this.entry('connection', {
      revision: this.mediaRevision,
      recording: recording.id,
      previous: previous?.id ?? null,
      profile,
      restore: this.resumeAt
    });
    this.element.load();
  }

  attachTrack(track) {
    for (const child of this.element.querySelectorAll('track')) child.remove();
    if (!track || !this.recording) return;
    const node = document.createElement('track');
    node.kind = 'captions';
    node.srclang = track.language;
    node.label = track.title;
    node.src = `/tracks/${this.recording.id}/${track.id}.vtt`;
    this.element.append(node);
    node.track.mode = 'hidden';
  }

  play() {
    this.playError = '';
    return this.element.play().catch((error) => {
      if (error.name !== 'AbortError') {
        this.playError = error.name;
        this.entry('failure', { message: error.message });
      }
    });
  }

  pause() {
    this.element.pause();
  }

  seek(time, origin = 'timeline') {
    if (!this.recording || !Number.isFinite(time)) return;
    const target = clamp(time, 0, this.recording.duration);
    // A new jump retires the outstanding one; its target becomes the abandoned
    // segment whose late arrival we must not mistake for our own landing.
    if (this.audition && origin !== 'selection') this.endAudition(false);
    this.lastStale = this.intent ? { staleTarget: this.intent.target, reason: 'superseded' } : null;
    if (this.intent) this.withdraw(this.intent, 'superseded');
    this.landing = null;
    this.unreached = null;
    const intent = {
      id: ++this.intentNumber,
      target,
      origin,
      asked: performance.now(),
      recording: this.recording.id,
      revision: this.mediaRevision
    };
    this.intent = intent;
    this.element.currentTime = target;
    this.entry('intent', { ...intent });
    return intent;
  }

  withdraw(intent, reason) {
    const record = { ...intent, reason, withdrawn: performance.now() };
    this.abandoned.push(record);
    if (this.abandoned.length > ABANDONED_HISTORY) this.abandoned.shift();
    this.entry('withdrawn', record);
  }

  // Classify a browser arrival: accepted only when it lands on the active
  // target. Arrivals at a superseded target are late feedback for a segment
  // that was already abandoned; they must not move the reading position.
  arrive(snapshot) {
    const landed = snapshot.time;
    const intent = this.intent;
    const stale = this.abandoned.find((item) => Math.abs(item.target - landed) <= LANDING_TOLERANCE
      && (!intent || Math.abs(item.target - intent.target) > LANDING_TOLERANCE));
    if (!intent) {
      if (stale) this.recordStale({ landed, target: null, staleTarget: stale.target, reason: 'late-arrival' });
      return;
    }
    if (Math.abs(landed - intent.target) <= LANDING_TOLERANCE) {
      this.intent = null;
      this.position = landed;
      this.lastStale = null;
      this.landing = { ...intent, landed, finished: performance.now() };
      if (this.audition?.seekId === intent.id) {
        this.audition.settled = true;
        this.audition.landed = landed;
      }
      this.entry('settled', { ...intent, landed, finished: this.landing.finished });
      return;
    }
    if (stale) {
      // The browser reported an abandoned segment. While another seek is still
      // in flight it is just early feedback; once seeking has stopped it means
      // the active target was never reached, so report that (without logging it).
      if (snapshot.seeking) {
        this.recordStale({ landed, target: intent.target, staleTarget: stale.target, reason: 'late-arrival' });
        return;
      }
      this.intent = null;
      this.position = landed;
      this.unreached = { ...intent, landed, finished: performance.now(), stale: true };
      this.entry('unreached', this.unreached);
      return;
    }
    if (snapshot.seeking) {
      this.entry('interim', { landed, target: intent.target, at: performance.now() });
      return;
    }
    this.intent = null;
    this.position = landed;
    this.unreached = { ...intent, landed, finished: performance.now() };
    this.entry('unreached', this.unreached);
  }

  recordStale(detail) {
    this.lastStale = { ...detail, at: performance.now() };
    this.entry('stale', this.lastStale);
  }

  // The media time the interface should treat as current: the requested
  // target while a jump is outstanding, and the stable position otherwise,
  // so a late arrival cannot pull captions or the clock backwards.
  displayTime() {
    if (this.intent) return this.intent.target;
    const audio = this.element;
    if (audio.seeking) return this.position;
    // While a late arrival is still reflected in the element, keep showing the
    // accepted position rather than the abandoned target the browser reports.
    if (this.lastStale && this.lastStale.landed !== null && this.lastStale.landed !== undefined
        && Math.abs(audio.currentTime - this.lastStale.landed) <= LANDING_TOLERANCE) {
      return this.position;
    }
    return audio.currentTime;
  }

  // The landing note is only relevant until playback moves away from the
  // accepted landing; once the clock has advanced past its tolerance there is
  // no outstanding jump to report.
  settleLanding() {
    if (this.intent) return;
    const here = this.element.currentTime;
    if (this.landing && Math.abs(here - this.landing.landed) > LANDING_TOLERANCE) this.landing = null;
    if (this.unreached && Math.abs(here - this.unreached.landed) > LANDING_TOLERANCE) this.unreached = null;
  }

  seekStatus() {
    if (this.intent) {
      const stale = this.lastStale?.staleTarget ?? null;
      return { state: 'pending', target: this.intent.target, landed: null, stale };
    }
    if (this.unreached) {
      return { state: 'unreached', target: this.unreached.target, landed: this.unreached.landed, stale: null };
    }
    if (this.landing) {
      return { state: 'landed', target: this.landing.target, landed: this.landing.landed, stale: null };
    }
    return { state: 'idle', target: null, landed: null, stale: null };
  }

  setRate(value) {
    const rate = Number(value);
    if ([0.75, 1, 1.25, 1.5, 2].includes(rate)) this.element.playbackRate = rate;
  }

  listen(range) {
    if (this.audition) this.endAudition(false);
    const intent = this.seek(range.start, 'selection');
    this.audition = {
      ...range, started: performance.now(), revision: this.mediaRevision,
      seekId: intent?.id ?? null, settled: false
    };
    this.entry('audition', { state: 'started', ...this.audition });
    return this.play();
  }

  endAudition(settled, landed) {
    const run = this.audition;
    if (!run) return;
    this.audition = null;
    this.entry('audition', { state: 'ended', ...run, settled, landed: landed ?? run.landed ?? null });
  }

  onNative(name) {
    if (name === 'loadedmetadata' && this.resumeAt !== null) {
      this.seek(this.resumeAt, 'restore');
      this.resumeAt = null;
    }
    const snapshot = this.snapshot();
    this.entry('native', { name, ...snapshot, at: performance.now() });
    if (name === 'seeked') this.arrive(snapshot);
    if (name === 'timeupdate') {
      this.settleLanding();
      if (this.audition && snapshot.time >= this.audition.end) {
        this.pause();
        this.endAudition(this.audition.settled === true, snapshot.time);
      }
    }
  }

  snapshot() {
    const audio = this.element;
    const duration = Number.isFinite(audio.duration) ? audio.duration : (this.recording?.duration ?? 0);
    const buffered = readTimeRanges(audio.buffered);
    return {
      recording: this.recording?.id ?? null,
      revision: this.mediaRevision,
      time: audio.currentTime,
      duration,
      paused: audio.paused,
      seeking: audio.seeking,
      ready: audio.readyState,
      network: audio.networkState,
      rate: audio.playbackRate,
      buffered,
      bufferEnd: continuousEnd(buffered),
      seekable: readTimeRanges(audio.seekable),
      track: audio.textTracks[0]?.activeCues?.length ?? 0
    };
  }
}
