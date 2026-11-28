// Ponte do console remoto contra um console SIMULADO que segue o protocolo do
// wmux 2.61.0 (pareamento por /api/pair, WebSocket /ws com cookie + chave no
// subprotocolo, `hello` como primeiro quadro). Tudo em 127.0.0.1.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { connect, createTranslator, loadCredential, pair, parsePairingLink } from '../src/remote-console-bridge.mjs';

// O servidor WebSocket de teste usa o pacote `ws` que já vem com o wmux; sem ele, o teste de ponta a ponta é pulado.
const wsPath = join(homedir(), 'wmux', 'app', 'resources', 'cli', 'node_modules', 'ws');
const WebSocketServer = existsSync(wsPath) ? createRequire(import.meta.url)(wsPath).WebSocketServer : null;

const S = (n) => `surf-0000000${n}-0000-4000-8000-00000000000${n}`;

test('link de pareamento: só o segredo é usado; endereço não loopback é recusado na base', async () => {
  assert.deepEqual(parsePairingLink('https://pc.tailnet.example/#pair=abc123'), { secret: 'abc123' });
  assert.throws(() => parsePairingLink('http://127.0.0.1:9790/'), /LINK_SEM_SEGREDO/);
  const dir = mkdtempSync(join(tmpdir(), 'menezes-rc-'));
  const link = join(dir, 'link.txt');
  writeFileSync(link, 'http://127.0.0.1:9790/#pair=abc');
  await assert.rejects(pair({ linkFile: link, stateDir: dir, base: 'http://10.0.0.5:9790', fetchImpl: async () => { throw new Error('não devia chamar'); } }), /SO_LOOPBACK/);
});

test('tradução: done/blocked do notify, unblocked pela lista; rótulo e texto nunca saem', () => {
  const tr = createTranslator();
  assert.deepEqual(tr({ t: 'agents', list: [{ s: S(1), state: 'blocked', label: 'segredo' }] }, 1), []); // primeira lista só semeia
  assert.deepEqual(tr({ t: 'notify', kind: 'done', s: S(2), label: 'texto', at: 5 }), [{ type: 'finished', surfaceId: S(2), at: 5 }]);
  assert.deepEqual(tr({ t: 'notify', kind: 'blocked', s: S(1), label: 'x', at: 6 }), [{ type: 'blocked', surfaceId: S(1), at: 6 }]);
  assert.deepEqual(tr({ t: 'agents', list: [{ s: S(1), state: 'working' }] }, 7), [{ type: 'unblocked', surfaceId: S(1), at: 7 }]);
  assert.deepEqual(tr({ t: 'notify', kind: 'done', s: '../x' }), []);
  assert.deepEqual(tr({ t: 'term.data', s: S(1), data: 'tela' }), []);
});

test('ponta a ponta contra console simulado: pareia como leitura, recebe avisos de dois workspaces, só envia hello/ping', { skip: !WebSocketServer && 'pacote ws do wmux ausente' }, async (t) => {
  const SECRET = 'segredo-de-uso-unico';
  const KEY = 'chave-da-pagina';
  const COOKIE = 'dev_1.tok_abc';
  const received = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const origin = `http://127.0.0.1:${server.address().port}`;
      if (req.url !== '/api/pair' || req.headers.origin !== origin || JSON.parse(body).secret !== SECRET) { res.writeHead(410); res.end('{}'); return; }
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': `wmux_rc=${COOKIE}; HttpOnly; SameSite=Strict; Path=/` });
      res.end(JSON.stringify({ ok: true, device: { id: 'dev_1', name: 'x', scope: 'viewer' }, key: KEY }));
    });
  });
  const wss = new WebSocketServer({ noServer: true, handleProtocols: (p) => (p.has('wmux') ? 'wmux' : false) });
  server.on('upgrade', (req, socket, head) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const ok = req.url === '/ws' && req.headers.origin === origin && req.headers.cookie === `wmux_rc=${COOKIE}`
      && (req.headers['sec-websocket-protocol'] || '').split(',').map((s) => s.trim()).includes(`wmux-key.${KEY}`);
    if (!ok) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        received.push(msg.t);
        if (msg.t !== 'hello') return;
        ws.send(JSON.stringify({ t: 'welcome' }));
        ws.send(JSON.stringify({ t: 'agents', list: [{ s: S(1), workspaceId: 'ws-a', state: 'working' }, { s: S(2), workspaceId: 'ws-b', state: 'working' }] }));
        ws.send(JSON.stringify({ t: 'notify', kind: 'done', s: S(1), label: 'Workspace A', at: 100 }));
        ws.send(JSON.stringify({ t: 'notify', kind: 'blocked', s: S(2), label: 'Workspace B', at: 101 }));
        ws.send(JSON.stringify({ t: 'agents', list: [{ s: S(1), state: 'idle' }, { s: S(2), state: 'working' }] }));
        ws.send(JSON.stringify({ t: 'notify', kind: 'blocked', s: S(1), label: 'Workspace A', at: 102 }));
        ws.send(JSON.stringify({ t: 'notify', kind: 'done', s: S(2), label: 'Workspace B', at: 103 }));
      });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { wss.close(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const dir = mkdtempSync(join(tmpdir(), 'menezes-rc-'));
  const linkFile = join(dir, 'link.txt');
  writeFileSync(linkFile, `https://outro-endereco.example/#pair=${SECRET}`);
  const paired = await pair({ linkFile, stateDir: dir, base });
  assert.deepEqual(paired, { deviceId: 'dev_1', scope: 'viewer' });
  assert.equal(existsSync(linkFile), false, 'link de uso único apagado');
  const cred = loadCredential(dir);
  assert.ok(!JSON.stringify(cred).includes(SECRET), 'segredo de pareamento não fica em disco');

  const events = [];
  const done = new Promise((resolve) => {
    const bridge = connect({ cred, onEvent: (e) => { events.push(e); if (events.length === 5) { bridge.stop(); resolve(); } } });
  });
  await done;
  assert.deepEqual(events.map((e) => [e.type, e.surfaceId]), [
    ['finished', S(1)], ['blocked', S(2)], ['unblocked', S(2)], ['blocked', S(1)], ['finished', S(2)],
  ]);
  for (const e of events) assert.deepEqual(Object.keys(e), ['type', 'surfaceId', 'at']);
  assert.deepEqual([...new Set(received)], ['hello'], 'a ponte não abre terminal nem digita');
  assert.ok(!readFileSync(join(dir, 'device.json'), 'utf8').includes('Workspace'));
});
