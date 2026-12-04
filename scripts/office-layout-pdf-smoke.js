'use strict';

// Run with Node: node scripts/office-layout-pdf-smoke.js <electron.exe> [screenshot-dir]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

function localLow() {
  assert.equal(process.platform, 'win32');
  assert.ok(process.env.LOCALAPPDATA, 'LOCALAPPDATA is required for the isolated profile');
  return fs.realpathSync(path.resolve(process.env.LOCALAPPDATA, '../LocalLow'));
}

function launch() {
  const { spawnSync } = require('node:child_process');
  const [electron, screenshots] = process.argv.slice(2);
  assert.ok(electron, 'Pass the absolute path to the installed Electron executable');
  const profile = fs.mkdtempSync(path.join(localLow(), 'agent-office-layout-pdf-'));
  try {
    const scratch = path.join(profile, 'scratch');
    fs.mkdirSync(scratch);
    const env = { ...process.env, TEMP: scratch, TMP: scratch };
    delete env.ELECTRON_RUN_AS_NODE;
    const args = [__filename, profile];
    if (screenshots) args.push(fs.realpathSync(screenshots));
    const result = spawnSync(fs.realpathSync(electron), args, {
      cwd: scratch, env, stdio: 'inherit', timeout: 110000,
    });
    if (result.error) throw result.error;
    process.exitCode = result.status === null ? 1 : result.status;
  } finally {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
  }
}

function twoPagePdf() {
  const stream = (color) => {
    const paint = `q\n${color} rg\n0 0 580 380 re f\nQ\n`;
    return `<< /Length ${Buffer.byteLength(paint)} >>\nstream\n${paint}endstream`;
  };
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    ...[5, 6].map((id) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 580 380] /Resources << >> /Contents ${id} 0 R >>`),
    stream('1 0.12 0.05'),
    stream('0.04 0.88 0.96'),
  ];
  let text = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f \n'];
  for (const [i, object] of objects.entries()) {
    offsets.push(`${String(Buffer.byteLength(text)).padStart(10, '0')} 00000 n \n`);
    text += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(text);
  return Buffer.from(`${text}xref\n0 ${offsets.length}\n${offsets.join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

function fixtureServer() {
  const pdf = twoPagePdf();
  const inline = pdf.toString('base64');
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Connection', 'close');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (url.pathname === '/synthetic.pdf') {
      res.writeHead(200, {
        'Content-Type': 'application/pdf', 'Content-Disposition': 'inline', 'Content-Length': pdf.length,
      });
      res.end(pdf);
      return;
    }
    const kind = url.searchParams.get('kind');
    const page = url.searchParams.get('page');
    if (url.pathname !== '/' || !['http', 'blob', 'data'].includes(kind) || !['1', '2'].includes(page)) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'nonce-pdf-smoke'; style-src 'nonce-pdf-smoke'; frame-src 'self' blob: data:");
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><title>Isolated PDF smoke</title>
<style nonce="pdf-smoke">
html,body{margin:0;height:100%;background:#191919}
header{height:26px;background:#9b24dc}
iframe{display:block;border:0;width:100%;height:calc(100% - 26px)}
</style><header aria-label="Capture control"></header><iframe title="Two-page synthetic PDF"></iframe>
<script nonce="pdf-smoke">
const kind = ${JSON.stringify(kind)};
const inline = ${JSON.stringify(inline)};
let src = '/synthetic.pdf';
if (kind === 'data') src = 'data:application/pdf;base64,' + inline;
if (kind === 'blob') {
  const bytes = Uint8Array.from(atob(inline), (c) => c.charCodeAt(0));
  src = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
}
document.querySelector('iframe').src = src + '#page=${page}&zoom=page-fit';
</script>`);
  });
}

// Chromium's native viewer may render thumbnails too. Only accept large fills in
// the central part of the iframe and require the parent-page sentinel separately.
function measure(image) {
  const { width, height } = image.getSize();
  const pixels = image.toBitmap({ scaleFactor: 1 });
  assert.ok(width > 500 && height > 400 && pixels.length === width * height * 4, 'Expected a full BGRA capture');
  const counts = { red: 0, cyan: 0, sentinel: 0 };
  let samples = 0;
  for (let y = 80; y < height - 12; y += 4) {
    for (let x = Math.floor(width * 0.27); x < width * 0.9; x += 4) {
      const i = (y * width + x) * 4;
      const b = pixels[i], g = pixels[i + 1], r = pixels[i + 2];
      if (r > 220 && g < 85 && b < 70) counts.red++;
      if (r < 65 && g > 190 && b > 210) counts.cyan++;
      samples++;
    }
  }
  for (let x = 20; x < width - 20; x += 10) {
    const i = (12 * width + x) * 4;
    if (pixels[i] > 185 && pixels[i + 1] < 90 && pixels[i + 2] > 110) counts.sentinel++;
  }
  return { red: counts.red / samples, cyan: counts.cyan / samples, sentinel: counts.sentinel > width / 20 };
}

async function probe(win, url, page) {
  const [expected, other] = page === 1 ? ['red', 'cyan'] : ['cyan', 'red'];
  await win.loadURL(url);
  const until = Date.now() + 4200;
  let image, coverage, rendered = false;
  do {
    image = await win.webContents.capturePage();
    if (!image.isEmpty()) {
      coverage = measure(image);
      rendered = coverage.sentinel && coverage[expected] >= 0.12 && coverage[expected] > coverage[other] + 0.1;
      if (rendered) break;
    }
    await delay(200);
  } while (Date.now() < until);
  assert.ok(coverage?.sentinel, 'Host-page color marker not captured');
  return { image, coverage, rendered };
}

async function runElectron() {
  const { app, BrowserWindow } = require('electron');
  const [profileArg, screenshots] = process.argv.slice(2);
  const profile = fs.realpathSync(profileArg);
  assert.ok(path.dirname(profile).toLowerCase() === localLow().toLowerCase() &&
    /^agent-office-layout-pdf-/.test(path.basename(profile)), 'Refusing to use a non-fixture profile');
  assert.deepEqual(fs.readdirSync(profile), ['scratch'], 'Expected a new fixture profile');
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.setPath('crashDumps', profile);
  app.setAppLogsPath(profile);
  // Match the other isolated Electron smokes; retain the renderer sandbox.
  app.disableHardwareAcceleration();
  assert.equal(process.versions.electron, '22.3.27');
  assert.equal(process.versions.node, '16.17.1');
  assert.match(process.versions.chrome, /^108\./);
  assert.equal(app.commandLine.hasSwitch('no-sandbox'), false, 'This fixture requires Electron sandboxing');
  console.log(`Electron ${process.versions.electron}, Node ${process.versions.node}, Chromium ${process.versions.chrome}; Windows ${require('node:os').release()}`);
  console.log(`Isolated profile: ${profile}`);
  await app.whenReady();
  const server = fixtureServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const results = {};
  try {
    // Do not let closing the first test window terminate the application.
    app.on('window-all-closed', () => {});
    for (const mode of ['default', 'enabled']) {
      const win = new BrowserWindow({
        width: 1060, height: 810, useContentSize: true, show: true, autoHideMenuBar: true,
        webPreferences: {
          sandbox: true, contextIsolation: true, nodeIntegration: false,
          backgroundThrottling: false, partition: `pdf-layout-${mode}`,
          ...(mode === 'enabled' ? { plugins: true } : {}),
        },
      });
      const ses = win.webContents.session;
      let downloadAttempts = 0;
      ses.on('will-download', (event) => { downloadAttempts++; event.preventDefault(); });
      ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, done) => {
        done({ cancel: new URL(details.url).origin !== origin });
      });
      try {
        const prefs = win.webContents.getLastWebPreferences();
        assert.equal(prefs.sandbox, true);
        assert.equal(prefs.contextIsolation, true);
        assert.equal(prefs.nodeIntegration, false);
        results[mode] = {};
        for (const kind of ['http', 'blob', 'data']) {
          const pair = [];
          for (const page of [1, 2]) {
            const result = await probe(win, `${origin}/?kind=${kind}&page=${page}`, page);
            const { red, cyan } = result.coverage;
            console.log(`${mode} ${kind} page ${page}: ${result.rendered ? 'painted' : 'not painted'} (red ${(red * 100).toFixed(1)}%, cyan ${(cyan * 100).toFixed(1)}%)`);
            pair.push(result);
            if (screenshots && mode === 'enabled' && kind === 'http') {
              const file = path.join(screenshots, `office-layout-pdf-http-page-${page}.png`);
              fs.writeFileSync(file, result.image.toPNG(), { flag: 'wx' });
              console.log(`Capture: ${file}`);
            }
          }
          results[mode][kind] = pair.map(({ rendered }) => rendered);
        }
        const info = await win.webContents.executeJavaScript(`({
          available: navigator.pdfViewerEnabled, plugins: Array.from(navigator.plugins, ({name}) => name)
        })`);
        console.log(`${mode}: navigator=${JSON.stringify(info)}; cancelled download attempts=${downloadAttempts}`);
      } finally {
        win.destroy();
      }
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  console.log(`Matrix: ${JSON.stringify(results)}`);
  assert.deepEqual(results.default.http, [false, false], 'Default window unexpectedly painted the native PDF pages');
  assert.deepEqual(results.enabled.http, [true, true], 'HTTP PDF must visibly paint both distinct pages when plugins are enabled');
  console.log('PASS: native PDF rendering confirmed by page-specific pixels, not iframe load events');
}

module.exports = { twoPagePdf, fixtureServer };

if (require.main === module) {
  if (process.versions.electron) {
    runElectron().then(() => require('electron').app.exit(0), (error) => {
      console.error(error);
      require('electron').app.exit(1);
    });
  } else {
    launch();
  }
}
