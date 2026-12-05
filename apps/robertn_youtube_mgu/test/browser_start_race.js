'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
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
  throw new Error('Timed out waiting for browser');
}

class Browser extends EventEmitter {
  constructor() {
    super();
    this.starts = 0;
    this.running = false;
    this.events = [];
  }
  start() {
    this.starts++;
    this.events.push('start' + this.starts);
    if (this.failNext) {
      this.failNext = false;
      this.running = true;
      return Promise.reject(new Error('startup failed'));
    }
    if (this.starts === 1 || this.deferNext) {
      this.deferNext = false;
      return new Promise((resolve) => {
        this.finishFirst = () => { this.running = true; resolve({}); };
      });
    }
    this.running = true;
    return Promise.resolve({});
  }
  resize() {
    this.events.push('resize');
    return new Promise((resolve) => {
      this.finishResize = () => { this.running = true; resolve({}); };
    });
  }
  stop() { this.running = false; this.events.push('stop'); }
  destroy() { this.running = false; }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-web-start-'));
  const socketPath = path.join(dir, 'b.sock');
  const browser = new Browser();
  const service = createService({ appUid: 12345, peerUid: () => 12345,
    createBrowser: () => browser, report: (message) => { throw new Error(message); } });
  const client = new WebClient(socketPath);
  client.on('failure', (error) => { throw error; });
  try {
    await new Promise((resolve) => service.listen(socketPath, resolve));
    client.connect();
    await until(() => client.ready);
    client.setAllowed(true);
    const first = client.request('start', { url: 'https://www.youtube.com/' }).catch(() => {});
    await until(() => browser.starts === 1);
    client.setAllowed(false);
    await first;
    await until(() => browser.events.indexOf('stop') >= 0);
    client.setAllowed(true);
    const second = client.request('start', { url: 'https://www.youtube.com/' });
    await wait(50);
    assert.strictEqual(browser.starts, 1, 'a new start waits for cancelled startup to settle');
    browser.finishFirst();
    await second;
    assert.strictEqual(browser.running, true, 'the current browser remains running');
    assert.deepStrictEqual(browser.events, ['start1', 'stop', 'stop', 'start2'],
      'late startup is stopped before the next browser starts');

    const resizing = client.request('start', { url: 'https://www.youtube.com/', width: 1280, height: 340 })
      .catch(() => {});
    await until(() => !!browser.finishResize);
    client.setAllowed(false);
    await resizing;
    await until(() => browser.events.filter((event) => event === 'stop').length === 3);
    client.setAllowed(true);
    const afterResize = client.request('start', { url: 'https://www.youtube.com/' });
    await wait(50);
    assert.strictEqual(browser.starts, 3, 'a new start waits for cancelled resizing to settle');
    browser.finishResize();
    await afterResize;
    assert.deepStrictEqual(browser.events.slice(-4), ['resize', 'stop', 'stop', 'start4'],
      'late resize is stopped before the next browser starts');
    assert.strictEqual(browser.running, true);

    browser.failNext = true;
    await assert.rejects(client.request('start', { url: 'https://www.youtube.com/' }), /startup failed/);
    assert.strictEqual(browser.running, false, 'failed startup cleans up a partially started browser');

    browser.deferNext = true;
    browser.finishFirst = null;
    const stopping = client.request('start', { url: 'https://www.youtube.com/' }).catch(() => {});
    await until(() => !!browser.finishFirst);
    await client.request('stop');
    const afterStop = client.request('start', { url: 'https://www.youtube.com/' });
    await wait(50);
    assert.strictEqual(browser.starts, 6, 'a new start waits for explicitly stopped startup');
    browser.finishFirst();
    await stopping;
    await afterStop;
    assert.deepStrictEqual(browser.events.slice(-4), ['start6', 'stop', 'stop', 'start7']);
    assert.strictEqual(browser.running, true);
  } finally {
    client.close();
    await new Promise((resolve) => service.close(resolve));
    if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
    fs.rmdirSync(dir);
  }
  console.log('browser service: cancelled startup cannot outlive foreground loss');
}

main().catch((error) => { console.error(error.stack); process.exitCode = 1; });
