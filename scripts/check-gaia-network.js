#!/usr/bin/env node
// Checks whether this server can reach GAIA and the SAEON repository over
// WebDAV (https://<host>/remote.php/dav/files/<user>/), and by which route.
// No dependencies. Never prints passwords.
//
//   node scripts/check-gaia-network.js [path/to/.env]
//
// GAIA_USER / GAIA_PASS are read from the environment or the .env file.
// REPO_USER / REPO_PASS are optional; without them the repository is tested
// without a login, where a 401 still proves the network path is open.
// Addresses to try besides DNS: GAIA_INTERNAL_IP, GAIA_PUBLIC_IP,
// REPO_INTERNAL_IP, REPO_PUBLIC_IP (any left unset are skipped).

const fs = require('fs');
const os = require('os');
const dns = require('dns').promises;
const net = require('net');
const https = require('https');
const path = require('path');

const TIMEOUT_MS = 8000;

const TARGETS = [
  { host: 'gaia.saeon.ac.za', prefix: 'GAIA' },
  { host: 'repository.saeon.ac.za', prefix: 'REPO' },
];

function loadEnv(file) {
  if (!file || !fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    process.env[m[1]] = v;
  }
}

function tcp(ip) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const s = net.connect({ host: ip, port: 443 });
    const done = r => { s.destroy(); resolve({ ...r, ms: Date.now() - t0 }); };
    s.setTimeout(TIMEOUT_MS, () => done({ ok: false, why: 'timed out' }));
    s.on('connect', () => done({ ok: true }));
    s.on('error', e => done({ ok: false, why: e.code || e.message }));
  });
}

function request(host, ip, method, urlPath, auth) {
  return new Promise(resolve => {
    const headers = { Host: host, 'User-Agent': 'network-check' };
    if (method === 'PROPFIND') headers.Depth = '0';
    if (auth) headers.Authorization = 'Basic ' + Buffer.from(auth.user + ':' + auth.pass).toString('base64');
    const req = https.request({ host: ip, servername: host, port: 443, method, path: urlPath, headers, timeout: TIMEOUT_MS }, res => {
      let body = '';
      res.on('data', c => { if (body.length < 4000) body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, why: 'timed out' }); });
    req.on('error', e => resolve({ status: 0, why: e.code || e.message }));
    req.end();
  });
}

function describe(r) {
  if (!r.status) return `no answer (${r.why})`;
  if (r.body.includes('"installed"')) return `${r.status} Nextcloud`;
  if (r.status === 403 && r.body.trim().startsWith('<!DOCTYPE html')) return '403 firewall page';
  return String(r.status);
}

function davMeaning(status, withLogin) {
  if (status === 207) return 'login works';
  if (status === 401) return withLogin ? 'path open, login refused' : 'path open (no login sent)';
  if (status === 429) return 'path open, account rate-limited';
  return '';
}

(async () => {
  loadEnv(process.argv[2] || path.join(__dirname, '..', '.env'));

  console.log('Server:', os.hostname(), '| node', process.version);
  const ips = Object.values(os.networkInterfaces()).flat().filter(a => a.family === 'IPv4' && !a.internal).map(a => a.cidr);
  console.log('Own addresses:', ips.join(', ') || 'none');

  const summary = [];
  for (const t of TARGETS) {
    t.internal = process.env[`${t.prefix}_INTERNAL_IP`];
    t.public = process.env[`${t.prefix}_PUBLIC_IP`];
    t.userVar = `${t.prefix}_USER`;
    t.passVar = `${t.prefix}_PASS`;
    console.log(`\n== ${t.host}`);
    let dnsIp = null;
    try { dnsIp = (await dns.lookup(t.host, { family: 4 })).address; } catch (e) { console.log('  DNS: failed', e.code); }
    if (dnsIp) console.log(`  DNS: ${dnsIp} (${dnsIp === t.internal ? 'internal' : dnsIp === t.public ? 'public' : 'other'})`);

    const user = process.env[t.userVar];
    const pass = process.env[t.passVar];
    const auth = user && pass ? { user, pass } : null;
    const davUser = encodeURIComponent(user || 'check');

    const routes = [['internal', t.internal], ['public', t.public]].filter(([, ip]) => ip);
    if (dnsIp && ![t.internal, t.public].includes(dnsIp)) routes.push(['dns', dnsIp]);

    for (const [label, ip] of routes) {
      const c = await tcp(ip);
      if (!c.ok) {
        console.log(`  ${label.padEnd(8)} ${ip.padEnd(16)} port 443: BLOCKED (${c.why}, ${c.ms} ms)`);
        summary.push(`${t.host} ${label}: blocked`);
        continue;
      }
      const st = await request(t.host, ip, 'GET', '/status.php');
      const dav = await request(t.host, ip, 'PROPFIND', `/remote.php/dav/files/${davUser}/`, auth);
      const meaning = davMeaning(dav.status, !!auth);
      console.log(`  ${label.padEnd(8)} ${ip.padEnd(16)} port 443: open (${c.ms} ms) | status.php: ${describe(st)} | WebDAV: ${describe(dav)}${meaning ? ' — ' + meaning : ''}`);
      const verdict = [207, 401, 429].includes(dav.status) ? `WebDAV REACHABLE (${meaning})`
        : st.body.includes('"installed"') ? `site answers, WebDAV BLOCKED (${describe(dav)})`
        : `BLOCKED (${describe(st)})`;
      summary.push(`${t.host} ${label}: ${verdict}`);
    }
    if (!auth) console.log(`  (no ${t.userVar}/${t.passVar} set: WebDAV tested without a login)`);
  }

  console.log('\nSummary');
  for (const s of summary) console.log('  ' + s);
})();
