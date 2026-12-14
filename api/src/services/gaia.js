// WebDAV client for GAIA (SAEON Nextcloud). Paths are relative to the account's files, e.g. "0_INCOMING/FDS/GFW".

const fs           = require('fs');
const { Readable } = require('stream');

const BASE = (process.env.GAIA_URL || 'https://gaia.saeon.ac.za').replace(/\/+$/, '');
const USER = process.env.GAIA_USER;
const PASS = process.env.GAIA_PASS;
const ROOT = (process.env.GAIA_ROOT || '').replace(/^\/+|\/+$/g, '');

const AUTH    = USER && PASS ? 'Basic ' + Buffer.from(`${USER}:${PASS}`).toString('base64') : null;
const OC_NS   = 'xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"';
const TIMEOUT = 120_000;

function isConfigured() {
  return !!(AUTH && ROOT);
}

class GaiaError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

const encodePath = p => p.split('/').filter(Boolean).map(encodeURIComponent).join('/');
const filesUrl   = p => `${BASE}/remote.php/dav/files/${encodeURIComponent(USER)}/${encodePath(p)}`;

async function request(method, url, { headers = {}, body, timeout = TIMEOUT, duplex } = {}) {
  return fetch(url, {
    method, body, duplex,
    headers: { Authorization: AUTH, ...headers },
    signal:  AbortSignal.timeout(timeout),
  });
}

function fail(what, res) {
  return new GaiaError(`GAIA ${what} failed (HTTP ${res.status})`, res.status);
}

// Creates missing parents too
async function ensureFolder(path) {
  const parts = path.split('/').filter(Boolean);
  for (let i = 1; i <= parts.length; i++) {
    const sub = parts.slice(0, i).join('/');
    const res = await request('MKCOL', filesUrl(sub) + '/');
    if (res.status === 201 || res.status === 405) continue;      // created, or already there
    throw fail(`create folder ${sub}`, res);
  }
}

// [] when the folder does not exist
async function listFiles(path) {
  const res = await request('PROPFIND', filesUrl(path) + '/', {
    headers: { Depth: '1', 'Content-Type': 'application/xml' },
    body:    `<?xml version="1.0"?><d:propfind ${OC_NS}><d:prop><d:resourcetype/></d:prop></d:propfind>`,
  });
  if (res.status === 404) return [];
  if (res.status !== 207) throw fail(`list ${path}`, res);
  const xml = await res.text();
  const names = [];
  for (const m of xml.matchAll(/<d:response>([\s\S]*?)<\/d:response>/g)) {
    if (m[1].includes('<d:collection/>')) continue;
    const href = (m[1].match(/<d:href>([^<]+)<\/d:href>/) || [])[1];
    if (href) names.push(decodeURIComponent(href.split('/').filter(Boolean).pop()));
  }
  return names;
}

// Never overwrites: false when the name is taken
async function putFile(localPath, remotePath) {
  const size = fs.statSync(localPath).size;
  const res  = await request('PUT', filesUrl(remotePath), {
    headers: { 'If-None-Match': '*', 'Content-Length': String(size), 'Content-Type': 'application/octet-stream' },
    body:    Readable.toWeb(fs.createReadStream(localPath)),
    duplex:  'half',
    timeout: Math.max(TIMEOUT, size / 50_000),      // allow at least ~50 KB/s
  });
  if (res.status === 201 || res.status === 204) return true;
  if (res.status === 412) return false;
  throw fail(`upload ${remotePath}`, res);
}

// Overwrites (used only for the README)
async function writeText(remotePath, text) {
  const res = await request('PUT', filesUrl(remotePath), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    body:    text,
  });
  if (res.status !== 201 && res.status !== 204) throw fail(`write ${remotePath}`, res);
}

async function exists(remotePath) {
  const res = await request('PROPFIND', filesUrl(remotePath), { headers: { Depth: '0' } });
  if (res.status === 207) return true;
  if (res.status === 404) return false;
  throw fail(`check ${remotePath}`, res);
}

// Nextcloud's file id stays the same when the file is moved or renamed
async function fileId(remotePath) {
  const res = await request('PROPFIND', filesUrl(remotePath), {
    headers: { Depth: '0', 'Content-Type': 'application/xml' },
    body:    `<?xml version="1.0"?><d:propfind ${OC_NS}><d:prop><oc:fileid/></d:prop></d:propfind>`,
  });
  if (res.status !== 207) throw fail(`read file id of ${remotePath}`, res);
  const id = ((await res.text()).match(/<oc:fileid>(\d+)<\/oc:fileid>/) || [])[1];
  return id ? Number(id) : null;
}

// Never overwrites: false when the destination exists
async function move(fromPath, toPath) {
  const res = await request('MOVE', filesUrl(fromPath), {
    headers: { Destination: filesUrl(toPath), Overwrite: 'F' },
  });
  if (res.status === 201 || res.status === 204) return true;
  if (res.status === 412) return false;
  throw fail(`move ${fromPath}`, res);
}

async function addComment(id, message) {
  const res = await request('POST', `${BASE}/remote.php/dav/comments/files/${id}`, {
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ actorType: 'users', verb: 'comment', message }),
  });
  if (res.status !== 201) throw fail('add comment', res);
}

// Tags are GAIA-wide and only an admin can delete them
const tagIds = new Map();

async function loadTags() {
  const res = await request('PROPFIND', `${BASE}/remote.php/dav/systemtags/`, {
    headers: { Depth: '1', 'Content-Type': 'application/xml' },
    body:    `<?xml version="1.0"?><d:propfind ${OC_NS}><d:prop><oc:id/><oc:display-name/></d:prop></d:propfind>`,
  });
  if (res.status !== 207) throw fail('list tags', res);
  for (const m of (await res.text()).matchAll(/<d:response>([\s\S]*?)<\/d:response>/g)) {
    const id   = (m[1].match(/<oc:id>(\d+)<\/oc:id>/) || [])[1];
    const name = (m[1].match(/<oc:display-name>([^<]*)<\/oc:display-name>/) || [])[1];
    if (id && name) tagIds.set(name.toLowerCase(), Number(id));
  }
}

async function tagId(name) {
  const key = name.toLowerCase();
  if (!tagIds.has(key)) await loadTags();
  if (tagIds.has(key)) return tagIds.get(key);
  const res = await request('POST', `${BASE}/remote.php/dav/systemtags/`, {
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ name, userVisible: true, userAssignable: true }),
  });
  if (res.status === 409) { await loadTags(); return tagIds.get(key); }   // made meanwhile
  if (res.status !== 201) throw fail(`create tag ${name}`, res);
  const id = Number((res.headers.get('content-location') || '').split('/').pop());
  tagIds.set(key, id);
  return id;
}

async function addTags(id, names) {
  for (const name of names) {
    const res = await request('PUT', `${BASE}/remote.php/dav/systemtags-relations/files/${id}/${await tagId(name)}`);
    if (res.status !== 201 && res.status !== 409) throw fail(`tag ${name}`, res);   // 409: already tagged
  }
}

module.exports = {
  ROOT, isConfigured, GaiaError,
  ensureFolder, listFiles, putFile, writeText, exists, fileId, move, addComment, addTags,
};
