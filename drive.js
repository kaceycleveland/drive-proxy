import { randomUUID } from 'node:crypto';

export const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(id) && id !== 'root';
export const folderType = 'application/vnd.google-apps.folder';
const fields = 'id,name,mimeType,size,modifiedTime,parents,trashed';
const base = 'https://www.googleapis.com';
const files = '/drive/v3/files';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function googleError(status) {
  if (status === 404) return new HttpError(404, 'File not found');
  if (status === 412) return new HttpError(409, 'File changed');
  if (status === 429) return new HttpError(503, 'Drive busy');
  return new HttpError(502, 'Google request failed');
}

export function createDrive(config, request = fetch) {
  const { folderId, clientId, clientSecret, refreshToken } = config;
  let token, expires = 0, refreshing;

  async function refresh() {
    const response = await request('https://oauth2.googleapis.com/token', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      body: new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: refreshToken,
        client_id: clientId, client_secret: clientSecret
      })
    });
    if (!response.ok) throw googleError();
    const data = await response.json();
    if (!data.access_token) throw googleError();
    expires = Date.now() + (Number(data.expires_in) - 60) * 1000;
    token = data.access_token;
    return token;
  }

  async function call(path, params, { method = 'GET', body, type, etag } = {}) {
    if (!(Date.now() < expires)) {
      refreshing ??= refresh().finally(() => { refreshing = undefined; });
      await refreshing;
    }
    const headers = { Authorization: 'Bearer ' + token };
    if (type) headers['Content-Type'] = type;
    if (etag) headers['If-Match'] = etag;
    const query = new URLSearchParams({ supportsAllDrives: true, ...params });
    const response = await request(base + path + '?' + query, {
      method, headers, body, redirect: 'error', signal: AbortSignal.timeout(30000)
    });
    if (!response.ok) {
      if (response.status === 401) expires = 0;
      await response.body?.cancel();
      throw googleError(response.status);
    }
    return response;
  }

  async function checkFolder() {
    const folder = await (await call(files + '/' + folderId, { fields: 'id,mimeType,trashed' })).json();
    if (folder.id !== folderId || folder.mimeType !== folderType || folder.trashed !== false)
      throw new HttpError(503, 'Configured folder unavailable');
  }

  function allowed(file) {
    return validId(file.id) && file.trashed === false &&
      Array.isArray(file.parents) && file.parents.length === 1 && file.parents[0] === folderId &&
      typeof file.mimeType === 'string' && !file.mimeType.startsWith('application/vnd.google-apps.');
  }

  function checked(file, id) {
    if (!allowed(file) || file.id !== id) throw new HttpError(404, 'File not found');
    return file;
  }

  async function lookup(id) {
    if (!validId(id)) throw new HttpError(404, 'File not found');
    const response = await call(files + '/' + id, { fields });
    return { file: checked(await response.json(), id), etag: response.headers.get('etag') };
  }

  async function list(pageToken) {
    const data = await (await call(files, {
      q: "'" + folderId + "' in parents and trashed = false",
      fields: 'nextPageToken,files(' + fields + ')', includeItemsFromAllDrives: true,
      pageSize: 100, ...(pageToken && { pageToken })
    })).json();
    return { files: data.files.filter(allowed), nextPageToken: data.nextPageToken };
  }

  async function create(name, bytes, type) {
    const boundary = randomUUID();
    const metadata = JSON.stringify({ name, parents: [folderId], mimeType: type });
    const body = Buffer.concat([
      Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
        metadata + '\r\n--' + boundary + '\r\nContent-Type: ' + type + '\r\n\r\n'),
      bytes, Buffer.from('\r\n--' + boundary + '--\r\n')
    ]);
    const response = await call('/upload' + files, { uploadType: 'multipart', fields }, {
      method: 'POST', body, type: 'multipart/related; boundary=' + boundary
    });
    const file = await response.json();
    return checked(file, file.id);
  }

  async function update(id, bytes, name) {
    const { file, etag } = await lookup(id);
    const media = bytes !== undefined;
    const response = await call((media ? '/upload' : '') + files + '/' + id,
      media ? { uploadType: 'media', fields } : { fields }, {
        method: 'PATCH', etag, type: media ? file.mimeType : 'application/json',
        body: media ? bytes : JSON.stringify({ name })
      });
    return checked(await response.json(), id);
  }

  async function download(id) {
    await lookup(id);
    return call(files + '/' + id, { alt: 'media' });
  }

  return { checkFolder, lookup, list, create, update, download };
}
