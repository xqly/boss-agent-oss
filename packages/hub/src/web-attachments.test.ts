import assert from 'node:assert/strict';
import { it } from 'node:test';
import { parseHTML } from 'linkedom';

const { createAttachmentTray } = await import(new URL('../web/attachments.js', import.meta.url).href);

/**
 * The tray of files waiting to go with a message (ADR-0035), with uploads that answer
 * when the test says. What is guarded: a message naming a file's copy on a Leader the
 * form no longer starts on, and a file that moved to another box never finishing there.
 */
function tray() {
  const { document } = parseHTML('<!doctype html><ul id="list"></ul>');
  const uploads: Array<{ node: string; answer: () => void }> = [];
  const files = createAttachmentTray({
    list: document.getElementById('list'), t: (key: string) => key, icon: () => document.createElement('span'),
    upload: (_file: unknown, node: string) => new Promise((resolve) => {
      uploads.push({ node, answer: () => resolve({ ok: true, attachment: { id: `a_${node}`, name: 'shot.png' } }) });
    }),
    url: { createObjectURL: () => 'blob:shot', revokeObjectURL() {} },
  });
  return { files, uploads };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));
const shot = { name: 'shot.png', size: 9, type: 'image/png' };

it('names a file by its upload to the Leader chosen last, whichever upload answers first', async () => {
  const { files, uploads } = tray();
  files.add([shot], 'alpha');
  files.retarget('beta');
  uploads[1]!.answer();
  uploads[0]!.answer();
  await settled();
  assert.deepEqual(files.items.map((item: any) => [item.node, item.status, item.info?.id]), [['beta', 'ready', 'a_beta']]);
  files.retarget('alpha');
  assert.equal(files.blocking(), true, 'a message waits for the new copy');
  uploads[2]!.answer();
  await settled();
  assert.deepEqual(files.items.map((item: any) => item.info?.id), ['a_alpha']);
  assert.deepEqual(uploads.map((upload) => upload.node), ['alpha', 'beta', 'alpha']);
});

it('finishes an upload in the box its file moved to meanwhile', async () => {
  const { files, uploads } = tray();
  files.select('new');
  files.add([shot], 'alpha');
  files.move('new', 's_1');
  assert.equal(files.items.length, 0);
  uploads[0]!.answer();
  await settled();
  files.select('s_1');
  assert.deepEqual(files.items.map((item: any) => [item.status, item.info?.id]), [['ready', 'a_alpha']]);
});
