// End-to-End-Test für den MCP-Server unter /mcp und den Einmal-Link.
//
// Braucht beide lokalen Server wie tools/test-api.mjs:
//
//   npx wrangler dev --port 8788
//   npx wrangler dev --port 8789 --host download.veerka.mp
//   node tools/test-mcp.mjs
//
// Geprüft wird über die Abhol-Seite, ob das Eingeworfene wirklich ankommt –
// und vor allem, dass /mcp nichts herausgibt.

import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';

const UP = process.env.UPLOAD_BASE   || 'http://localhost:8788';
const DL = process.env.DOWNLOAD_BASE || 'http://localhost:8789';
const TEST_PREFIX = 'TESTLAUF-';

const vars = Object.fromEntries(
  readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8')
    .split('\n').filter(Boolean).map(l => l.split(/=(.*)/s).slice(0, 2)),
);

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function totp(secret, offsetSteps = 0) {
  let bits = 0, value = 0; const key = [];
  for (const ch of secret.toUpperCase().replace(/[=\s-]/g, '')) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { key.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  const counter = Math.floor(Date.now() / 1000 / 30) + offsetSteps;
  const msg = Buffer.alloc(8);
  msg.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  msg.writeUInt32BE(counter >>> 0, 4);
  const sig = createHmac('sha1', Buffer.from(key)).update(msg).digest();
  const off = sig[sig.length - 1] & 0x0f;
  const bin = ((sig[off] & 0x7f) << 24) | (sig[off + 1] << 16) | (sig[off + 2] << 8) | sig[off + 3];
  return String(bin % 1_000_000).padStart(6, '0');
}

let passed = 0, failed = 0;
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else    { failed++; console.log(`  ✗ ${name}${detail ? '  → ' + detail : ''}`); }
}

let nextId = 1;
async function rpc(method, params, { base = UP, headers = {}, notification = false } = {}) {
  const body = { jsonrpc: '2.0', method, ...(params ? { params } : {}) };
  if (!notification) body.id = nextId++;
  const res = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* leer */ }
  return { status: res.status, json, text };
}

const call = (name, args, opts) => rpc('tools/call', { name, arguments: args }, opts);
const textOf = r => r.json?.result?.content?.[0]?.text ?? '';

// ── Protokoll ───────────────────────────────────────────────────────────────

console.log('\nProtokoll');

const init = await rpc('initialize', {
  protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' },
});
check('initialize', init.status === 200 && init.json?.result?.serverInfo?.name === 'rohrpost', init.text);
check('Protokollversion des Clients übernommen', init.json?.result?.protocolVersion === '2025-06-18');

const alt = await rpc('initialize', { protocolVersion: '1999-01-01', capabilities: {} });
check('unbekannte Version → neueste eigene', /^\d{4}-\d{2}-\d{2}$/.test(alt.json?.result?.protocolVersion ?? ''));

const note = await rpc('notifications/initialized', null, { notification: true });
check('Benachrichtigung → 202 ohne Inhalt', note.status === 202 && note.text === '', 'HTTP ' + note.status);

const ping = await rpc('ping');
check('ping', ping.status === 200 && ping.json?.result && !ping.json.error);

const list = await rpc('tools/list');
const namen = (list.json?.result?.tools ?? []).map(t => t.name).sort();
check('genau die drei Einwurf-Werkzeuge',
  JSON.stringify(namen) === JSON.stringify(['create_upload_link', 'send_file', 'send_note']), namen.join(','));
check('jedes Werkzeug mit inputSchema',
  (list.json?.result?.tools ?? []).every(t => t.inputSchema?.type === 'object'));

const unbekannt = await call('list_files', {});
check('unbekanntes Werkzeug abgelehnt', unbekannt.json?.error?.code === -32602, unbekannt.text);

const methode = await rpc('resources/list');
check('unbekannte Methode abgelehnt', methode.json?.error?.code === -32601, methode.text);

const get = await fetch(UP + '/mcp');
check('GET → 405 (kein SSE-Strom)', get.status === 405, 'HTTP ' + get.status);

const kaputt = await fetch(UP + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{nope' });
check('kaputtes JSON → Parse error', kaputt.status === 400 && (await kaputt.json()).error?.code === -32700);

const fremd = await rpc('ping', null, { headers: { Origin: 'https://boese.example' } });
check('fremder Origin → 403', fremd.status === 403, 'HTTP ' + fremd.status);

const stapel = await fetch(UP + '/mcp', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify([{ jsonrpc: '2.0', id: 'a', method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/x' }]),
});
const stapelJson = await stapel.json();
check('Stapel: eine Antwort je Anfrage mit id', Array.isArray(stapelJson) && stapelJson.length === 1 && stapelJson[0].id === 'a');

const dlMcp = await fetch(DL + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
check('/mcp gibt es unter der Abhol-Adresse nicht', dlMcp.status === 404, 'HTTP ' + dlMcp.status);

const zuGross = await fetch(UP + '/mcp', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { x: 'a'.repeat(7 * 1024 * 1024) } }),
});
check('übergroße Anfrage → 413, bevor sie gelesen wird', zuGross.status === 413, 'HTTP ' + zuGross.status);

const zuViele = await fetch(UP + '/mcp', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ jsonrpc: '2.0', id: i, method: 'ping' }))),
});
check('Stapel mit über 20 Aufrufen abgelehnt', zuViele.status === 400, 'HTTP ' + zuViele.status);

// ── Einwerfen ───────────────────────────────────────────────────────────────

console.log('\nEinwerfen');

const stempel = Date.now().toString(36);
const notizText = `${TEST_PREFIX}Notiz ${stempel} https://example.com`;

const n1 = await call('send_note', { text: notizText });
check('send_note', n1.json?.result?.isError === false, n1.text);

const n2 = await call('send_note', { text: '   ' });
check('leerer Text → Werkzeugfehler', n2.json?.result?.isError === true, n2.text);

const txtName = `${TEST_PREFIX}mcp-${stempel}.md`;
const txtInhalt = '# Hallo\n\nÄrger mit Umlauten? Nö. 🚀\n';
const f1 = await call('send_file', { name: txtName, content: txtInhalt });
check('send_file als Text', f1.json?.result?.isError === false, f1.text);

const binName = `${TEST_PREFIX}mcp-${stempel}.bin`;
const binInhalt = Buffer.from(Array.from({ length: 300 }, (_, i) => i % 256));
const f2 = await call('send_file', { name: binName, content: binInhalt.toString('base64'), encoding: 'base64' });
check('send_file als Base64', f2.json?.result?.isError === false, f2.text);

const f3 = await call('send_file', { name: 'x.bin', content: '!!!kein base64!!!', encoding: 'base64' });
check('ungültiges Base64 → Werkzeugfehler', f3.json?.result?.isError === true, f3.text);

const f4 = await call('send_file', {
  name: 'gross.bin', content: Buffer.alloc(4 * 1024 * 1024 + 1).toString('base64'), encoding: 'base64',
});
check('über 4 MB direkt → Werkzeugfehler mit Hinweis auf Link',
  f4.json?.result?.isError === true && textOf(f4).includes('create_upload_link'), f4.text.slice(0, 200));

const f5 = await call('send_file', { content: 'x' });
check('fehlender Name → Werkzeugfehler', f5.json?.result?.isError === true, f5.text);

const f6 = await call('send_file', { name: TEST_PREFIX + '../../etc/passwd', content: 'x' }, {
  headers: { Authorization: 'Bearer irgendwas' },
});
check('Pfad im Namen wird entschärft', f6.json?.result?.isError === false && !textOf(f6).includes('/'), textOf(f6));

// ── Einmal-Link ─────────────────────────────────────────────────────────────

console.log('\nEinmal-Link');

const linkName = `${TEST_PREFIX}link-${stempel}.bin`;
const l1 = await call('create_upload_link', { name: linkName });
let link = null;
try { link = JSON.parse(textOf(l1)); } catch { /* unten geprüft */ }
check('create_upload_link liefert URL', Boolean(link?.url), l1.text);

// Lokal steht in request.url die erste Route statt localhost – der Link zeigt
// also auf die echte Adresse. Für den Test auf den lokalen Server umbiegen.
const lokal = u => { const x = new URL(u); return UP + x.pathname + x.search; };
const linkUrl = lokal(link.url);

const grossInhalt = Buffer.alloc(12 * 1024 * 1024, 3);
const p1 = await fetch(linkUrl, { method: 'PUT', body: grossInhalt });
check('PUT 12 MB auf den Link', p1.status === 200, 'HTTP ' + p1.status + ' ' + await p1.clone().text());

const p2 = await fetch(linkUrl, { method: 'PUT', body: Buffer.from('nochmal') });
check('zweiter PUT auf denselben Link → 409', p2.status === 409, 'HTTP ' + p2.status);

const l2 = JSON.parse(textOf(await call('create_upload_link', { name: TEST_PREFIX + 'zu-gross.bin' })));
const p3 = await fetch(lokal(l2.url), { method: 'PUT', body: Buffer.alloc(50 * 1024 * 1024 + 1) });
check('über 50 MB → 413', p3.status === 413, 'HTTP ' + p3.status);
const p3b = await fetch(lokal(l2.url), { method: 'PUT', body: Buffer.from('passt doch') });
check('nach Ablehnung bleibt der Link nutzbar', p3b.status === 200, 'HTTP ' + p3b.status);

const p4 = await fetch(UP + '/api/drop?upload=erfunden', { method: 'PUT', body: Buffer.from('x') });
check('erfundener Link → 404', p4.status === 404, 'HTTP ' + p4.status);

const l3 = JSON.parse(textOf(await call('create_upload_link', { name: 'teil.bin' })));
const token3 = new URL(l3.url).searchParams.get('upload');
const p5 = await fetch(`${UP}/api/upload/part?upload=${encodeURIComponent(token3)}&part=1`, {
  method: 'PUT', body: Buffer.from('x'),
});
check('Link-Token taugt nicht für /api/upload/part', p5.status === 404, 'HTTP ' + p5.status);
const p5b = await fetch(UP + '/api/upload/abort', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ upload: token3 }),
});
check('Link-Token taugt nicht für /api/upload/abort', p5b.status === 404, 'HTTP ' + p5b.status);

const p6 = await fetch(DL + '/api/drop?upload=' + encodeURIComponent(token3), { method: 'PUT', body: Buffer.from('x') });
check('/api/drop gibt es unter der Abhol-Adresse nicht', p6.status === 404, 'HTTP ' + p6.status);

// ── Kommt es an? ────────────────────────────────────────────────────────────

console.log('\nAuf der Abhol-Seite');

let token = null;
for (const fenster of [0, 1, -1]) {
  const res = await fetch(DL + '/api/unlock', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: totp(vars.TOTP_SECRET, fenster) }),
  });
  if (res.ok) { token = (await res.json()).token; break; }
}
check('freigeschaltet', Boolean(token));
const auth = { Authorization: 'Bearer ' + token };

const dateien = (await (await fetch(DL + '/api/files', { headers: auth })).json()).files ?? [];
async function inhalt(name) {
  const f = dateien.find(d => d.name === name);
  if (!f) return null;
  const res = await fetch(DL + '/api/files/download?key=' + encodeURIComponent(f.key), { headers: auth });
  return Buffer.from(await res.arrayBuffer());
}

const t = await inhalt(txtName);
check('Textdatei unverändert angekommen', t?.toString('utf8') === txtInhalt);
const b = await inhalt(binName);
check('Base64-Datei unverändert angekommen', b?.equals(binInhalt));
const g = await inhalt(linkName);
check('Link-Datei unverändert angekommen', g?.equals(grossInhalt), g ? g.length + ' Bytes' : 'fehlt');
check('Größe in der Liste stimmt', dateien.find(d => d.name === linkName)?.size === grossInhalt.length);

const notizen = (await (await fetch(DL + '/api/notes', { headers: auth })).json()).notes ?? [];
check('Notiz angekommen', notizen.some(n => n.text === notizText));

console.log(`\n${passed} bestanden, ${failed} fehlgeschlagen\n`);
process.exit(failed ? 1 : 0);
