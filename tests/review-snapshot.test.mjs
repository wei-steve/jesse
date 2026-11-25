import test from 'node:test';
import assert from 'node:assert/strict';
import { captureCancelled, captureCurrentTab, displayMediaRequest, PageCaptureUnsupported, withDisplayFrame,
  gridLayout, snapshotFileName, utcStamp } from '../jesse/static/review/snapshot.mjs';

const size = (width, height) => ({ width, height });

test('gridLayout puts two columns under the header band, rows gap apart', () => {
  const layout = gridLayout([size(400, 200), size(400, 200), size(400, 200)], 2, 8, 28);
  assert.equal(layout.width, 808);
  assert.equal(layout.height, 28 + 200 + 8 + 200);
  assert.deepEqual(layout.cells, [
    { x: 0, y: 28, width: 400, height: 200 },
    { x: 408, y: 28, width: 400, height: 200 },
    { x: 0, y: 236, width: 400, height: 200 },
  ]);
});

test('columns widen to their widest image and images are centred in their cell', () => {
  const layout = gridLayout([size(300, 100), size(500, 120)], 2, 10, 0);
  assert.equal(layout.width, 810);
  assert.equal(layout.height, 120);
  assert.deepEqual(layout.cells, [
    { x: 0, y: 10, width: 300, height: 100 },
    { x: 310, y: 0, width: 500, height: 120 },
  ]);
});

test('a single image does not leave an empty second column', () => {
  const layout = gridLayout([size(320, 180)], 2, 8, 28);
  assert.equal(layout.width, 320);
  assert.equal(layout.height, 208);
  assert.deepEqual(layout.cells, [{ x: 0, y: 28, width: 320, height: 180 }]);
});

test('no images keeps only the header height', () => {
  assert.deepEqual(gridLayout([], 2, 8, 28), { width: 0, height: 28, headerHeight: 28, gap: 8, columns: 2, cells: [] });
  assert.deepEqual(gridLayout(undefined).cells, []);
});

test('snapshot file names are UTC, compact and keep the label readable', () => {
  const when = new Date('2026-11-12T15:30:45Z');
  assert.equal(snapshotFileName(when, '3m'), '20261112-153045-3m.png');
  assert.equal(snapshotFileName(when, 'finder-3m'), '20261112-153045-finder-3m.png');
  // Runs of other characters collapse into one dash; the label never carries a path or a space.
  assert.equal(snapshotFileName(when, 'review all/multi'), '20261112-153045-review-all-multi.png');
  assert.equal(snapshotFileName(when, '  ../3m  '), '20261112-153045-3m.png');
  assert.equal(snapshotFileName(when, ''), '20261112-153045-snapshot.png');
  assert.equal(snapshotFileName(when, 'a'.repeat(80)), `20261112-153045-${'a'.repeat(40)}.png`);
});

test('the header stamp is UTC minutes without a timezone suffix', () => {
  assert.equal(utcStamp(new Date('2026-10-27T20:21:33Z')), '2026-10-27 20:21');
});

// ---- Whole-tab capture -----------------------------------------------------

function fakeStream() {
  const stopped = [];
  return { stopped, getTracks: () => [{ stop: () => stopped.push('video') }, { stop: () => stopped.push('audio') }] };
}

const mediaDevicesOf = stream => ({ calls: [], getDisplayMedia(options) { this.calls.push(options); return Promise.resolve(stream); } });

test('displayMediaRequest asks for one browser-tab frame and nothing else', () => {
  assert.deepEqual(displayMediaRequest(), {
    video: { displaySurface: 'browser' },
    audio: false,
    preferCurrentTab: true,
    selfBrowserSurface: 'include',
  });
});

test('a cancelled or refused picker is silent, other picker errors are not', () => {
  assert.equal(captureCancelled(Object.assign(new Error('closed'), { name: 'AbortError' })), true);
  assert.equal(captureCancelled(Object.assign(new Error('denied'), { name: 'NotAllowedError' })), true);
  assert.equal(captureCancelled(new Error('boom')), false);
  assert.equal(captureCancelled(null), false);
});

test('withDisplayFrame draws one frame with the picker options and stops every track', async () => {
  const stream = fakeStream();
  const devices = mediaDevicesOf(stream);
  const result = await withDisplayFrame(devices, received => {
    assert.equal(received, stream);
    return { width: 800, height: 600 };
  });
  assert.deepEqual(result, { width: 800, height: 600 });
  assert.deepEqual(devices.calls, [displayMediaRequest()]);
  assert.deepEqual(stream.stopped, ['video', 'audio']);
});

test('withDisplayFrame stops the tracks even when drawing fails', async () => {
  const stream = fakeStream();
  await assert.rejects(withDisplayFrame(mediaDevicesOf(stream), () => { throw new Error('draw failed'); }), /draw failed/);
  assert.deepEqual(stream.stopped, ['video', 'audio']);
});

test('withDisplayFrame returns null when the owner closes the picker', async () => {
  const devices = { getDisplayMedia: () => Promise.reject(Object.assign(new Error('closed'), { name: 'AbortError' })) };
  let drawn = false;
  assert.equal(await withDisplayFrame(devices, () => { drawn = true; }), null);
  assert.equal(drawn, false);
});

test('withDisplayFrame surfaces a picker that fails for another reason', async () => {
  const devices = { getDisplayMedia: () => Promise.reject(new Error('被系统策略禁止')) };
  await assert.rejects(withDisplayFrame(devices, () => null), /被系统策略禁止/);
});

test('a browser without getDisplayMedia reports PageCaptureUnsupported', async () => {
  for (const devices of [undefined, {}, { getDisplayMedia: 'nope' }]) {
    await assert.rejects(withDisplayFrame(devices, () => null), error => error instanceof PageCaptureUnsupported);
  }
  // Node's navigator has no mediaDevices, so the real entry point reports the same thing instead of crashing.
  await assert.rejects(captureCurrentTab(), error => error instanceof PageCaptureUnsupported);
});
