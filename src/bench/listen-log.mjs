const POSITION_ORIGINS = new Set(['timeline', 'chapter', 'cue', 'waveform']);

export class ListenLog extends EventTarget {
  constructor(session) {
    super();
    this.session = session;
    this.rows = [];
    this.serial = 0;
    // A checkpoint is only written once the browser has actually arrived at
    // the requested target. Superseded, withdrawn, or unreached seeks never
    // become entries, so they cannot impersonate an audited sample.
    session.addEventListener('settled', ({ detail }) => {
      if (!POSITION_ORIGINS.has(detail.origin)) return;
      this.append('position', {
        start: detail.landed,
        target: detail.target,
        landed: detail.landed,
        via: detail.origin,
        seekId: detail.id,
        label: '远点已核听'
      });
    });
    session.addEventListener('audition', ({ detail }) => {
      if (detail.state === 'started') {
        this.append('selection', {
          start: detail.start, end: detail.end, seekId: detail.seekId, settled: false, label: '区间已试听'
        });
      }
      if (detail.state === 'ended') {
        const row = this.rows.find((item) => item.type === 'selection' && item.seekId === detail.seekId);
        if (!row) return;
        // A trial that was superseded or never reached its in-point is not a
        // listening sample: it cannot seed a handoff checkpoint.
        if (detail.settled && row.revision === this.session.mediaRevision) {
          row.settled = true;
          row.landed = detail.landed;
        } else {
          this.rows = this.rows.filter((item) => item !== row);
        }
        this.changed();
      }
    });
  }

  append(type, fields) {
    const row = {
      key: `L${++this.serial}`,
      type,
      ...fields,
      recording: this.session.recording.id,
      revision: this.session.mediaRevision
    };
    this.rows.unshift(row);
    if (this.rows.length > 60) this.rows.pop();
    this.changed();
    return row;
  }

  word(cue, word, index) {
    return this.append('word', { cueId: cue.id, index, start: cue.start, label: `词位 · ${word}` });
  }

  // Only entries that belong to the current source, line and revision are
  // recallable evidence; a line switch retires everything from the old take.
  current() {
    return this.rows.filter((row) =>
      row.recording === this.session.recording?.id && row.revision === this.session.mediaRevision);
  }

  recall(key) {
    const item = this.current().find((row) => row.key === key);
    if (item) this.session.seek(item.start, 'checkpoint');
  }

  remove(key) {
    this.rows = this.rows.filter((row) => row.key !== key);
    this.changed();
  }

  changed() {
    this.dispatchEvent(new Event('change'));
  }
}
