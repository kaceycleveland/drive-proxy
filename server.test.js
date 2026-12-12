import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { serverFor, settings } from './server.js';
import { createDrive, folderType } from './drive.js';

const folder = { id: 'home', mimeType: folderType, trashed: false };
const file = { id: 'item', name: 'a', mimeType: 'text/plain', parents: ['home'], trashed: false };
const config = { folderId: 'home', secret: 'a'.repeat(40), refreshToken: 'refresh' };

async function setup(t) {
  const state = { calls: [], folder, file, refreshes: 0 };
  const drive = createDrive(config, async (url, options) => {
    if (url === 'https://oauth2.googleapis.com/token') {
      state.refreshes++;
      assert.equal(options.body.get('refresh_token'), 'refresh');
      return Response.json({ access_token: 'google', expires_in: 3600 });
    }
    assert.equal(options.headers.Authorization, 'Bearer google');
    const { pathname, searchParams } = new URL(url);
    state.calls.push({ pathname, searchParams, ...options });
    if (pathname.endsWith('/home')) return Response.json(state.folder);
    if (searchParams.get('alt') === 'media') return new Response('hello');
    if (pathname.endsWith('/files') && options.method === 'GET')
      return Response.json({ files: [file, folder, { ...file, parents: ['other'] }], nextPageToken: 'next' });
    return Response.json(state.file, { headers: { etag: '"123"' } });
  });
  const server = serverFor(drive, config.secret);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  state.send = (path, method = 'GET', body, type = 'text/plain', secret = config.secret) =>
    fetch('http://127.0.0.1:' + server.address().port + path, {
      method, body, headers: { Authorization: 'Bearer ' + secret, 'Content-Type': type }
    });
  state.drive = drive;
  return state;
}

test('configuration rejects aliases and query injection', () => {
  for (const id of ['root', "a' or 'b", '../other'])
    assert.throws(() => settings({ DRIVE_FOLDER_ID: id, PROXY_TOKEN: config.secret }), /Invalid DRIVE_FOLDER_ID/);
});

test('folder verification fails closed', async t => {
  const s = await setup(t);
  for (s.folder of [file, { ...folder, trashed: true }, { ...folder, id: 'other' }])
    await assert.rejects(s.drive.checkFolder(), /unavailable/);
});

test('rejects unauthorized and unsupported operations before Google', async t => {
  const s = await setup(t);
  assert.equal((await s.send('/files', 'GET', undefined, 'text/plain', 'bad')).status, 401);
  assert.equal((await s.send('/files?name=a&parents=other', 'POST', 'a')).status, 400);
  assert.equal((await s.send('/files/item', 'PATCH', '{"name":"a","parents":["other"]}', 'application/json')).status, 400);
  assert.equal((await s.send('/files/item', 'DELETE')).status, 405);
  assert.equal((await s.send('/files?name=x', 'POST', 'x', 'application/vnd.google-apps.shortcut')).status, 400);
  assert.equal(s.calls.length, 0);
});

test('list applies fixed query, passes pagination and filters responses', async t => {
  const s = await setup(t);
  assert.deepEqual(await (await s.send('/files?pageToken=abc')).json(), { files: [file], nextPageToken: 'next' });
  const params = s.calls.at(-1).searchParams;
  assert.equal(params.get('q'), "'home' in parents and trashed = false");
  assert.equal(params.get('pageToken'), 'abc');
});

test('no content requests or mutations for excluded IDs, even after a move', async t => {
  const s = await setup(t);
  assert.deepEqual(await (await s.send('/files/item')).json(), file);
  s.calls.length = 0;
  for (const patch of [{ parents: ['other'] }, { parents: [] }, { parents: ['home','other'] },
    { trashed: true }, { mimeType: folderType }, { mimeType: 'application/vnd.google-apps.shortcut' },
    { mimeType: 'application/vnd.google-apps.document' }, { id: 'different' }]) {
    s.file = { ...file, ...patch };
    assert.equal((await s.send('/files/item/content')).status, 404);
    assert.equal((await s.send('/files/item/content', 'PUT', 'x')).status, 404);
    assert.equal((await s.send('/files/item', 'PATCH', '{"name":"b"}', 'application/json')).status, 404);
  }
  assert.ok(s.calls.every(c => c.method === 'GET' && !c.searchParams.has('alt')));
});

test('multipart creation fixes the parent and preserves binary bytes', async t => {
  const s = await setup(t);
  const bytes = Buffer.from([0, 255, 3]);
  assert.equal((await s.send('/files?name=a', 'POST', bytes, 'application/octet-stream')).status, 201);
  const call = s.calls.at(-1);
  assert.equal(call.pathname, '/upload/drive/v3/files');
  assert.deepEqual(JSON.parse(call.body.toString().split('\r\n')[3]).parents, ['home']);
  assert.ok(call.body.includes(bytes));
});

test('download, replace and rename with cached OAuth token', async t => {
  const s = await setup(t);
  assert.equal(await (await s.send('/files/item/content')).text(), 'hello');
  assert.equal((await s.send('/files/item/content', 'PUT', 'new')).status, 200);
  const update = s.calls.at(-1);
  assert.equal(update.method, 'PATCH');
  assert.equal(update.headers['If-Match'], '"123"');
  assert.equal(update.body.toString(), 'new');
  assert.equal((await s.send('/files/item', 'PATCH', '{"name":"b"}', 'application/json')).status, 200);
  assert.deepEqual(JSON.parse(s.calls.at(-1).body), { name: 'b' });
  assert.equal(s.refreshes, 1);
});
