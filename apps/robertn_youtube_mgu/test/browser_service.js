'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const createService = require('../experiment/browser_service');
const WebClient = require('../src/web_client');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 250; i++) {
    if (check()) return;
    await wait(10);
  }
  throw new Error('Timed out waiting for browser service');
}

class Browser extends EventEmitter {
  constructor(gate) {
    super();
    this.gate = gate;
    this.calls = [];
    this.stops = [];
  }
  start(url) { this.calls.push(['start', url]); return Promise.resolve({}); }
  resize(width, height, zoom) { this.calls.push(['resize', width, height, zoom]); return Promise.resolve({}); }
  tap(x, y) { this.calls.push(['tap', x, y]); return Promise.resolve({}); }
  focusPage(delta) { this.calls.push(['focus', delta]); return Promise.resolve({}); }
  pressPage() { this.calls.push(['press']); return Promise.resolve({}); }
  mediaAction(action) { this.calls.push(['media', action]); return Promise.resolve({}); }
  stop(reason) { this.stops.push(reason); }
  destroy() { this.destroyed = true; }
}

async function main() {
  assert.throws(() => createService({}), /configuration required/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-web-service-'));
  const socketPath = path.join(dir, 'b.sock');
  const reports = [];
  let browser;
  let peers = 0;
  let first;
  let extra;
  let client;
  const service = createService({
    appUid: 12345,
    peerUid: () => ++peers === 1 ? 99999 : 12345,
    createBrowser: (gate) => { browser = new Browser(gate); return browser; },
    report: (message) => reports.push(message)
  });
  try {
    await new Promise((resolve) => service.listen(socketPath, resolve));
    first = net.createConnection(socketPath);
    await new Promise((resolve) => first.once('close', resolve));
    assert(reports.includes('Browser peer refused'), 'incorrect peer UID is refused');

    client = new WebClient(socketPath);
    client.on('failure', (error) => { throw error; });
    const frames = [];
    client.on('frame', (frame) => frames.push({ y: frame.y, rows: frame.rows, rgba: Buffer.from(frame.rgba) }));
    client.connect();
    await until(() => client.ready);
    client.setAllowed(true);
    await client.request('start', { url: 'https://www.youtube.com/' });
    assert.deepStrictEqual(browser.calls[0], ['start', 'https://www.youtube.com/']);
    await client.request('start', { url: 'https://www.youtube.com/?hl=tr', width: 1280, height: 340 });
    assert.deepStrictEqual(browser.calls.slice(1, 3),
      [['start', 'https://www.youtube.com/?hl=tr'], ['resize', 1280, 340, 100]]);
    await assert.rejects(client.request('start', { url: 'https://www.youtube.com/?hl=tr', width: 1281, height: 340 }),
      /Unsupported browser display size/);
    await assert.rejects(client.request('start', { url: 'https://example.com/' }), /Unsupported start URL/);

    extra = net.createConnection(socketPath);
    await new Promise((resolve) => extra.once('close', resolve));
    assert.strictEqual(reports.filter((message) => message === 'Browser peer refused').length, 2);

    const image = { width: 16, height: 16, rgba: Buffer.alloc(16 * 16 * 4, 1) };
    browser.emit('frame', image);
    await until(() => frames.length === 1);
    assert.strictEqual(frames[0].rows, 16);
    image.rgba.fill(9, 4 * 16 * 4, 6 * 16 * 4);
    browser.emit('frame', image);
    await until(() => frames.length === 2);
    assert.deepStrictEqual([frames[1].y, frames[1].rows], [4, 2]);
    assert.strictEqual(frames[1].rgba[4 * 16 * 4], 9);
    browser.emit('frame', image);
    await wait(20);
    assert.strictEqual(frames.length, 2, 'unchanged frames are not retransmitted');

    client.socket.pause();
    const largeImage = { width: 1280, height: 720, rgba: Buffer.alloc(1280 * 720 * 4, 1) };
    browser.emit('frame', largeImage);
    largeImage.rgba.fill(2);
    browser.emit('frame', largeImage);
    largeImage.rgba.fill(3);
    browser.emit('frame', largeImage);
    client.socket.resume();
    await until(() => frames.length > 2 && frames[frames.length - 1].rgba[0] === 3);

    await client.request('tap', { x: 3, y: 4 });
    assert.deepStrictEqual(browser.calls[3], ['tap', 3, 4]);
    await client.request('fullscreen');
    assert.deepStrictEqual(browser.calls[4], ['media', 'fullscreen']);
    await client.request('exitFullscreen');
    assert.deepStrictEqual(browser.calls[5], ['media', 'exit']);
    const packet = (value) => {
      const body = Buffer.from(JSON.stringify(value));
      const header = Buffer.alloc(8);
      header.writeUInt32LE(1, 0);
      header.writeUInt32LE(body.length, 4);
      return Buffer.concat([header, body]);
    };
    const generation = client.generation;
    client.generation += 2;
    client.socket.write(Buffer.concat([
      packet({ id: 901, op: 'tap', x: 7, y: 8 }),
      packet({ op: 'state', allowed: false, generation: generation + 1, frames: 2 }),
      packet({ op: 'state', allowed: true, generation: generation + 2, frames: 2 })
    ]));
    await wait(50);
    assert.strictEqual(browser.calls.length, 6, 'queued input from an older foreground generation is discarded');
    clearInterval(client.heartbeat);
    await until(() => browser.stops.indexOf('Application heartbeat expired') >= 0);
    await assert.rejects(client.request('tap', { x: 3, y: 4 }), /not in the foreground/);
    const count = frames.length;
    browser.emit('frame', image);
    await wait(20);
    assert.strictEqual(frames.length, count, 'expired heartbeat stops frame transmission');
    browser.emit('navigation', 'x'.repeat(512 * 1024));
    await until(() => !client.ready);
    assert(reports.some((message) => message.includes('Browser event failed: Browser response too large')),
      'oversized browser events are reported and close the connection without crashing');
    console.log('Experimental browser service: peer gating, frames, requests and watchdog passed');
  } finally {
    if (client) client.close();
    if (first) first.destroy();
    if (extra) extra.destroy();
    await new Promise((resolve) => service.close(resolve));
    if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
    fs.rmdirSync(dir);
  }
  assert.strictEqual(browser.destroyed, true);
}

main().catch((error) => { console.error(error.stack); process.exitCode = 1; });
