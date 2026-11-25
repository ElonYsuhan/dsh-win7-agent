'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');

const tokenPattern = /^[a-f0-9]{64}$/;
const nonce = () => crypto.randomBytes(32).toString('hex');
const portValid = (port) => Number.isInteger(port) && port > 0 && port <= 65535;

function endpoint() {
  const profile = process.env.LOCALAPPDATA;
  if (process.platform !== 'win32' || !profile || !path.isAbsolute(profile)) return null;
  const directory = path.join(profile, 'HESYN', 'DesktopLink');
  const scope = crypto.createHash('sha256').update(directory.toLowerCase())
    .update('\0' + (process.env.SESSIONNAME || 'desktop').toLowerCase()).digest('hex').slice(0, 32);
  return {
    directory,
    file: path.join(directory, scope + '.key'),
    pipe: '\\\\.\\pipe\\hesyn-desktop-v1-' + scope,
  };
}

function sign(key, ...message) {
  return crypto.createHmac('sha256', key).update(JSON.stringify(message)).digest('hex');
}

function matches(actual, expected) {
  return typeof actual === 'string' && tokenPattern.test(actual) &&
    crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}

function frames(socket, receive) {
  let pending = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    pending += chunk;
    if (pending.length > 4096) return socket.destroy();
    for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      try { receive(JSON.parse(line)); } catch { socket.destroy(); return; }
      if (socket.destroyed) return;
    }
  });
  return (value) => socket.write(JSON.stringify(value) + '\n');
}

async function listenLocalLink(panel, onSageFlow) {
  const endpointInfo = endpoint();
  if (!endpointInfo) return null;
  const sharedKey = nonce();
  const sockets = new Set();
  let active = null;
  const server = net.createServer((socket) => {
    if (sockets.size >= 16) return socket.destroy();
    sockets.add(socket);
    socket.setTimeout(3000, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      sockets.delete(socket);
      if (active === socket) {
        active = null;
        onSageFlow(null);
      }
    });
    const serverNonce = nonce();
    let clientNonce;
    let established = false;
    const reply = frames(socket, (message) => {
      if (established || !message || typeof message !== 'object') return socket.destroy();
      if (!clientNonce) {
        if (!tokenPattern.test(message.nonce || '')) return socket.destroy();
        clientNonce = message.nonce;
        return reply({ nonce: serverNonce, proof: sign(sharedKey, 'agent', clientNonce, serverNonce) });
      }
      const { port, mcpKey, proof } = message;
      if (!portValid(port) || !tokenPattern.test(mcpKey || '') ||
        !matches(proof, sign(sharedKey, 'sageflow', clientNonce, serverNonce, port, mcpKey))) {
        return socket.destroy();
      }
      const previous = active;
      active = socket;
      if (previous) previous.destroy();
      established = true;
      socket.setTimeout(0);
      reply({ port: panel.port, key: panel.key,
        proof: sign(sharedKey, 'panel', clientNonce, serverNonce, panel.port, panel.key) });
      onSageFlow({ port, mcpKey });
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpointInfo.pipe, resolve);
  });
  server.on('error', () => { for (const socket of sockets) socket.destroy(); });
  const pendingFile = endpointInfo.file + '.' + nonce();
  try {
    await fs.mkdir(endpointInfo.directory, { recursive: true, mode: 0o700 });
    await fs.writeFile(pendingFile, sharedKey, { flag: 'wx', mode: 0o600 });
    await fs.rename(pendingFile, endpointInfo.file);
  } catch (error) {
    for (const socket of sockets) socket.destroy();
    server.close();
    await fs.unlink(pendingFile).catch(() => {});
    throw error;
  }
  return async () => {
    for (const socket of sockets) socket.destroy();
    // Unpublish before releasing the address to a possible new Agent instance.
    await fs.unlink(endpointInfo.file).catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  };
}

module.exports = { listenLocalLink };
