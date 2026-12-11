import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openChromium } from './chromium.mjs';
import { openServer } from './local.mjs';

test('built workbench plays a real recording, seeks and assembles a reviewable handoff', { timeout: 40000 }, async (t) => {
  const siteRoot = fileURLToPath(new URL('../dist/', import.meta.url));
  const archive = await openServer({ siteRoot });
  t.after(archive.close);
  const browser = await openChromium();
  t.after(browser.close);
  const { cdp } = browser;
  await cdp.enable();
  await cdp.go(archive.url + '/');
  await cdp.until(`document.querySelector('#track-state').dataset.loaded === 'zh' && document.querySelector('#audio').readyState >= 1`);
  await cdp.value('#profile', 'direct');
  await cdp.until(`document.querySelector('#audio').currentSrc.includes('line=direct') && document.querySelector('#audio').readyState >= 2`);
  await cdp.click('[data-chapter="labels"]');
  await cdp.until(`Math.abs(document.querySelector('#audio').currentTime - 31.45) < 0.01 && !document.querySelector('#audio').seeking`);
  await cdp.until(`document.querySelector('#active-caption').textContent.includes('标签')`);
  await cdp.click('#play');
  await cdp.until(`document.querySelector('#audio').currentTime > 31.55`);
  await cdp.click('#pause');
  await cdp.click('#wave-load');
  await cdp.until(`document.querySelector('#wave-info').textContent.includes('64 个采样格')`);
  await cdp.value('#in-point', '31', 'input');
  await cdp.value('#out-point', '33', 'input');
  await cdp.click('#handoff-open');
  await cdp.click('#handoff-prepare');
  await cdp.until(`document.querySelector('#handoff-state').textContent === '交接文件可下载'`);
  const receipt = await cdp.evaluate(`document.querySelector('#receipt-fields').textContent`);
  assert.match(receipt, /CB-NORTH\/A/);
  assert.match(receipt, /96000/);
  assert.ok(cdp.responses.some(({ response }) => response.status === 206 && response.url.includes('use=waveform')));
  assert.ok(cdp.responses.some(({ response }) => response.status === 206 && response.url.includes('use=clip')));
  assert.equal(cdp.errors.length, 0, JSON.stringify(cdp.errors));
});

test('back-to-back chapter jumps keep only the actual landing as evidence', { timeout: 40000 }, async (t) => {
  const siteRoot = fileURLToPath(new URL('../dist/', import.meta.url));
  const archive = await openServer({ siteRoot });
  t.after(archive.close);
  const browser = await openChromium();
  t.after(browser.close);
  const { cdp } = browser;
  await cdp.enable();
  await cdp.go(archive.url + '/');
  await cdp.until(`document.querySelector('#track-state').dataset.loaded === 'zh' && document.querySelector('#audio').readyState >= 1`);
  // 窄带线路是默认档位：先点「桌上贴标」，未等抵达就点「交班钟」。
  await cdp.click('[data-chapter="labels"]');
  await cdp.click('[data-chapter="shift"]');
  await cdp.until(`!document.querySelector('#audio').seeking && Math.abs(document.querySelector('#audio').currentTime - 116.3) < 0.5`, 20000);
  const summary = await cdp.evaluate(`(() => {
    const rows = [...document.querySelectorAll('#listen-log li[data-type="position"]')].map((li) => li.dataset.start);
    return {
      rows,
      clock: document.querySelector('#transport-time').textContent,
      caption: document.querySelector('#active-caption').textContent
    };
  })()`);
  // 只为实际抵达的「交班钟」留下一条凭据，被放弃的「桌上贴标」不得冒作核样。
  assert.equal(JSON.stringify(summary.rows), JSON.stringify(['116.3']));
  assert.equal(summary.clock, '01:56.30');
  assert.equal(summary.caption, '最后确认交班钟已经校过');
  assert.equal(cdp.errors.length, 0, JSON.stringify(cdp.errors));
});
