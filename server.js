import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { createDrive, HttpError, validId } from './drive.js';

export function settings(env) {
  function required(key) {
    if (!env[key]?.trim()) throw new Error('Missing ' + key);
    return env[key].trim();
  }
  const folderId = required('DRIVE_FOLDER_ID');
  const secret = required('PROXY_TOKEN');
  const port = Number(env.PORT || 3000);
  if (!validId(folderId)) throw new Error('Invalid DRIVE_FOLDER_ID');
  if (!/^[!-~]{32,256}$/.test(secret)) throw new Error('Invalid PROXY_TOKEN');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  return {
    folderId, secret, port, host: env.HOST || '127.0.0.1',
    clientId: required('GOOGLE_CLIENT_ID'), clientSecret: required('GOOGLE_CLIENT_SECRET'),
    refreshToken: required('GOOGLE_REFRESH_TOKEN')
  };
}

function requireValid(condition) {
  if (!condition) throw new HttpError(400, 'Invalid request');
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function filename(name) {
  requireValid(typeof name === 'string' && name.trim() && name.length <= 255 &&
    !/[\/\\\x00-\x1f\x7f]/.test(name) && name !== '.' && name !== '..');
  return name;
}

export function serverFor(drive, secret) {
  const expected = Buffer.from('Bearer ' + secret);
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    function json(status, data) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    }
    try {
      const auth = Buffer.from(req.headers.authorization || '');
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
        res.setHeader('WWW-Authenticate', 'Bearer');
        throw new HttpError(401, 'Unauthorized');
      }
      const match = /^\/files(?:\/([A-Za-z0-9_-]+)(\/content)?)?(?:\?(.*))?$/.exec(req.url);
      if (!match) throw new HttpError(404, 'Route not found');
      const [, id, content, query] = match;
      const params = new URLSearchParams(query);
      const method = req.method;
      const key = !id && method === 'POST' ? 'name' : !id && method === 'GET' ? 'pageToken' : null;
      requireValid((!id || validId(id)) && (!params.size || (params.size === 1 && key && params.has(key))));
      const type = (req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim().toLowerCase();
      const methods = !id ? ['GET', 'POST'] : content ? ['GET', 'PUT'] : ['GET', 'PATCH'];
      if (!methods.includes(method)) {
        res.setHeader('Allow', methods.join(', '));
        throw new HttpError(405, 'Method not allowed');
      }

      let bytes, name;
      if (method === 'POST' || method === 'PUT') {
        if (method === 'POST') {
          name = filename(params.get('name'));
          requireValid(/^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/.test(type) &&
            !type.startsWith('application/vnd.google-apps.'));
        }
        bytes = await readBody(req, 5_000_000);
      } else if (method === 'PATCH') {
        requireValid(type === 'application/json');
        const raw = await readBody(req, 4096);
        let data;
        try { data = JSON.parse(raw); } catch { throw new HttpError(400, 'Invalid JSON'); }
        requireValid(data && Object.keys(data).length === 1 && Object.hasOwn(data, 'name'));
        name = filename(data.name);
      }

      await drive.checkFolder();
      if (method === 'POST') return json(201, await drive.create(name, bytes, type));
      if (method !== 'GET') return json(200, await drive.update(id, bytes, name));
      if (!id) return json(200, await drive.list(params.get('pageToken')));
      if (!content) return json(200, (await drive.lookup(id)).file);
      const response = await drive.download(id);
      res.setHeader('Content-Disposition', 'attachment');
      res.setHeader('Content-Type', 'application/octet-stream');
      if (response.body) await pipeline(response.body, res);
      else res.end();
    } catch (err) {
      if (res.headersSent) return res.destroy();
      if (err instanceof HttpError) return json(err.status, { error: err.message });
      json(502, { error: 'Drive unavailable' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.loadEnvFile(); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  const config = settings(process.env);
  const drive = createDrive(config);
  try {
    await drive.checkFolder();
    serverFor(drive, config.secret).listen(config.port, config.host,
      () => console.log('Drive proxy listening on', config.host, config.port));
  } catch {
    console.error('Cannot verify Drive folder. Check OAuth credentials, Drive API access and DRIVE_FOLDER_ID.');
    process.exitCode = 1;
  }
}
