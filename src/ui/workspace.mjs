import { byId, button, change, selectOptions, setText } from './elements.mjs';
import { positionLabel } from '../media/time.mjs';

export class SourcePicker {
  constructor(catalog, session, onPick) {
    this.session = session;
    selectOptions('recording', catalog.recordings, catalog.recordings[0].id);
    selectOptions('profile', catalog.profiles, 'narrow');
    change('recording', (id) => {
      const pick = catalog.recordings.find((recording) => recording.id === id);
      onPick(pick, byId('profile').value, pick.volume === session.recording?.volume);
    });
    change('profile', (profile) => onPick(session.recording, profile, true));
  }

  present(recording) {
    setText('recording-title', recording.title);
    const parts = [
      recording.description,
      `卷标 ${recording.origin}`,
      `全长 ${positionLabel(recording.duration, 0)}`,
      `说话人 ${recording.witnesses.join('、')}`
    ];
    setText('recording-summary', parts.join(' · '));
    const chapters = recording.chapters.map(({ time, title, cueId }) => button(
      `${title} · ${positionLabel(time)}`, () => this.session.seek(time, 'chapter'),
      { data: { chapter: cueId, time } }
    ));
    byId('chapters').replaceChildren(...chapters);
  }

  renderTransport() {
    const state = this.session.snapshot();
    const seek = this.session.seekStatus();
    const status = this.session.playError
      ? `未能播放 · ${this.session.playError}`
      : state.ready === 0
        ? '装载媒体'
        : seek.state === 'pending'
          ? `定位中 · 目标 ${positionLabel(seek.target, 3)}${seek.stale !== null && seek.stale !== seek.target ? ` · 已放弃 ${positionLabel(seek.stale, 3)}` : ''}`
          : state.seeking
            ? '定位中'
            : state.paused
              ? '暂停'
              : state.ready < 3 ? '等待媒体' : '播放中';
    setText('transport-state', status);
    setText('transport-time', positionLabel(this.session.displayTime()));
    const landing = seek.state === 'landed' && seek.target !== null && seek.landed !== null
      && Math.abs(seek.landed - seek.target) > 0.0005
      ? `目标 ${positionLabel(seek.target, 3)} · 实抵 ${positionLabel(seek.landed, 3)}`
      : seek.state === 'unreached' && seek.target !== null
        ? `未能抵达 ${positionLabel(seek.target, 3)} · 停留 ${positionLabel(seek.landed, 3)}`
        : '';
    setText('transport-landing', landing);
  }
}

export class DesktopLayout {
  constructor(render) {
    this.boxes = [byId('timeline'), byId('wave')];
    this.onResize = new ResizeObserver(() => render('timeline', 'wave'));
    for (const canvas of this.boxes) this.onResize.observe(canvas);
  }
}
