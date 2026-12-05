'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const Module = require('module');
const load = Module._load;
Module._load = function (name, parent, main) {
  if (name === './mgu_render_client.js') return { imageOp: (id, x, y, w, h) => ({ id, x, y, w, h }) };
  return load.call(this, name, parent, main);
};
const WebView = require('../src/web_view');
Module._load = load;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await wait(5);
  }
  throw new Error('Timed out waiting for fixture');
}
function packet(type, body) {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(type, 0);
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}
function json(value) { return packet(1, Buffer.from(JSON.stringify(value))); }
function frame(generation, width, height, y, rows, fill) {
  const head = Buffer.alloc(20);
  [generation, width, height, y, rows].forEach((value, i) => head.writeUInt32LE(value, i * 4));
  return packet(2, Buffer.concat([head, Buffer.alloc(width * rows * 4, fill)]));
}

class Renderer extends EventEmitter {
  constructor() {
    super();
    this.placement = { x: 0, y: 76, w: 2880, h: 764 };
    this.visible = false;
    this.frames = [];
    this.updates = [];
  }
  show(value) { this.visible = value; }
  pixmap(id, w, h) { this.pixmapSize = [id, w, h]; }
  pixels(id, rects, data) { this.updates.push({ id, rects, data: Buffer.from(data) }); }
  frameWords(value) { this.frames.push(value); }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yt-web-view-'));
  const socketPath = path.join(dir, 'b.sock');
  const renderer = new Renderer();
  const messages = [];
  const reports = [];
  let peer;
  let held;
  let rejectStart = false;
  let generation = 0;
  const server = net.createServer((socket) => {
    peer = socket;
    let input = Buffer.alloc(0);
    socket.on('data', (data) => {
      input = Buffer.concat([input, data]);
      while (input.length >= 8 && input.length >= 8 + input.readUInt32LE(4)) {
        const length = input.readUInt32LE(4);
        const value = JSON.parse(input.slice(8, 8 + length).toString());
        input = input.slice(8 + length);
        messages.push(value);
        if (value.op === 'state') generation = value.generation;
        if (value.op === 'start' && rejectStart) socket.write(json({ id: value.id, error: 'Start refused' }));
        else if (value.op === 'pageFocus') held = value.id;
        else if (value.id) socket.write(json({ id: value.id, result: { ok: true } }));
      }
    });
    socket.write(json({ event: 'ready' }));
  });
  let view;
  let missingView;
  let unsupportedView;
  let lateServer;
  let latePeer;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    view = new WebView(renderer, (value) => reports.push(value), { socketPath, retryMs: 20 });
    view.connect();
    await until(() => view.client.ready);
    view.rendererReady({ pixmap: true, frontGate: true });
    view.setVisible(true);
    assert.strictEqual(renderer.visible, true);
    assert.strictEqual(messages.some((m) => m.op === 'start'), false);
    assert.deepStrictEqual(Array.from(renderer.frames[0]), [1, 0],
      'a transparent first frame lets the renderer report on-screen state');
    view.tick();
    assert.deepStrictEqual(Array.from(renderer.frames[1]), [1, 0]);
    view.rendererState({ onScreen: true, front: true });
    await until(() => messages.some((m) => m.op === 'start') && view.started);
    const start = messages.find((m) => m.op === 'start');
    assert.strictEqual(start.url, 'https://www.youtube.com/?hl=tr');
    assert.deepStrictEqual([start.width, start.height], [1280, 340]);
    peer.write(json({ event: 'media', value: { playing: true, playerMode: true, paused: false, fullscreen: false } }));
    await until(() => messages.some((m) => m.op === 'fullscreen'));
    peer.write(json({ event: 'media', value: { playing: true, playerMode: true, paused: false, fullscreen: false } }));
    await wait(20);
    assert.strictEqual(messages.filter((m) => m.op === 'fullscreen').length, 1,
      'fullscreen is attempted only once per page');
    peer.write(json({ event: 'navigation', value: 'https://www.youtube.com/watch?v=other' }));
    peer.write(json({ event: 'media', value: { playing: true, playerMode: true, paused: false, fullscreen: false } }));
    await until(() => messages.filter((m) => m.op === 'fullscreen').length === 2);
    peer.write(json({ event: 'media', value: { playing: true, playerMode: true, paused: false, fullscreen: true } }));
    await until(() => view.fullscreen);
    view.controller({ knob: 100, press: 0, tilt: 10 });
    await until(() => messages.some((m) => m.op === 'exitFullscreen'));
    peer.write(json({ event: 'media', value: { playing: true, playerMode: true, paused: false, fullscreen: false } }));
    await until(() => !view.fullscreen);

    peer.write(frame(generation - 1, 16, 16, 0, 16, 12));
    await wait(20);
    assert.strictEqual(renderer.updates.length, 0, 'old generation must not render');
    peer.write(frame(generation, 16, 16, 4, 2, 33));
    await until(() => messages.some((m) => m.op === 'keyframe'));
    peer.write(frame(generation, 16, 16, 0, 16, 12));
    await until(() => renderer.updates.length === 1);
    peer.write(frame(generation, 16, 16, 4, 2, 33));
    await until(() => renderer.updates.length === 2);
    assert.deepStrictEqual(renderer.updates[1].rects, [{ x: 0, y: 4, w: 16, h: 2 }]);
    assert.strictEqual(renderer.updates[1].data[4 * 16 * 4], 33);
    renderer.frames.length = 0;
    view.tick();
    assert.strictEqual(renderer.frames.length, 1);
    assert.strictEqual(renderer.frames[0].w, 764, 'square image keeps its aspect');

    view.touch('down', 0, 100);
    view.touch('up', 0, 100);
    await wait(10);
    assert.strictEqual(messages.some((m) => m.op === 'tap'), false, 'letterbox does not send touches');
    view.touch('down', 1440, 382);
    view.touch('up', 1440, 382);
    await until(() => messages.some((m) => m.op === 'tap'));
    const tap = messages.find((m) => m.op === 'tap');
    assert.strictEqual(tap.x, 8);
    assert.strictEqual(tap.y, 8);

    view.controller({ knob: 100, press: 0, tilt: 0 });
    view.controller({ knob: 101, press: 1, tilt: 0 });
    await until(() => held);
    assert.strictEqual(messages.some((m) => m.op === 'pagePress'), false, 'press waits for focus');
    peer.write(json({ id: held, result: {} }));
    await until(() => messages.some((m) => m.op === 'pagePress'));
    view.controller({ knob: 101, press: 0, tilt: 10 });
    view.controller({ knob: 101, press: 0, tilt: 11 });
    await until(() => messages.some((m) => m.op === 'back'));
    await wait(10);
    assert.strictEqual(messages.filter((m) => m.op === 'back').length, 1, 'one held tilt sends one Back');
    view.rendererState({ onScreen: false, front: false });
    assert.strictEqual(view.client.allowed, false);
    const count = messages.filter((m) => m.op === 'tap').length;
    view.touch('down', 1440, 382);
    view.touch('up', 1440, 382);
    await wait(10);
    assert.strictEqual(messages.filter((m) => m.op === 'tap').length, count);
    assert.deepStrictEqual(reports, []);

    renderer.placement = { x: 0, y: 0, w: 1920, h: 720 };
    view.rendererState({ onScreen: true, front: true });
    await until(() => messages.filter((m) => m.op === 'start').length === 2 && view.started);
    const secondStart = messages.filter((m) => m.op === 'start')[1];
    assert.deepStrictEqual([secondStart.width, secondStart.height], [1280, 480],
      'browser size follows the renderer area when it changes');
    held = null;
    view.controller({ knob: 100, press: 0, tilt: 0 });
    view.controller({ knob: 101, press: 1, tilt: 0 });
    await until(() => held);
    const presses = messages.filter((m) => m.op === 'pagePress').length;
    view.rendererState({ onScreen: false, front: false });
    peer.write(json({ id: held, result: {} }));
    await wait(20);
    assert.strictEqual(messages.filter((m) => m.op === 'pagePress').length, presses,
      'queued input is cancelled when foreground is lost');

    view.rendererState({ onScreen: true, front: true });
    await until(() => messages.filter((m) => m.op === 'start').length === 3 && view.started);
    const disconnectedPeer = peer;
    const startsBeforeDisconnect = messages.filter((m) => m.op === 'start').length;
    peer.write(packet(2, Buffer.alloc(5)));
    await until(() => reports.some((value) => value.indexOf('Invalid browser frame') >= 0));
    assert.strictEqual(renderer.visible, false, 'malformed service frames fail closed');
    view.rendererState({ onScreen: true, front: true });
    await until(() => peer !== disconnectedPeer && view.client.ready && renderer.visible);
    assert.strictEqual(view.client.allowed, false, 'reconnection must wait for fresh renderer focus');
    assert.strictEqual(messages.filter((m) => m.op === 'start').length, startsBeforeDisconnect);
    view.rendererState({ onScreen: true, front: true });
    await until(() => messages.filter((m) => m.op === 'start').length === startsBeforeDisconnect + 1 && view.started);

    view.setVisible(false);
    peer.destroy();
    await until(() => !view.client.socket);
    await wait(60);
    assert.strictEqual(view.client.socket, null, 'a hidden view does not reconnect');
    view.setVisible(true);
    await until(() => view.client.ready && renderer.visible);
    assert.strictEqual(view.client.allowed, false, 'reopening also waits for fresh focus');
    view.rendererState({ onScreen: true, front: true });
    await until(() => messages.filter((m) => m.op === 'start').length === startsBeforeDisconnect + 2 && view.started);
    view.rendererState({ onScreen: false, front: false });
    rejectStart = true;
    view.rendererState({ onScreen: true, front: true });
    await until(() => reports.some((value) => value.indexOf('Start refused') >= 0));
    assert.strictEqual(renderer.visible, false, 'a failed start leaves the error screen visible');

    const unsupportedRenderer = new Renderer();
    const unsupportedReports = [];
    unsupportedView = new WebView(unsupportedRenderer, (value) => unsupportedReports.push(value));
    unsupportedView.setVisible(true);
    unsupportedView.rendererReady({ pixmap: true, frontGate: false });
    unsupportedView.setVisible(true);
    assert.strictEqual(unsupportedRenderer.visible, false);
    assert(unsupportedReports.some((value) => value.indexOf('foreground support') >= 0));

    const missingRenderer = new Renderer();
    const missingReports = [];
    const latePath = path.join(dir, 'missing.sock');
    missingView = new WebView(missingRenderer, (value) => missingReports.push(value),
      { socketPath: latePath, retryMs: 20 });
    missingView.rendererReady({ pixmap: true, frontGate: true });
    missingView.connect();
    missingView.setVisible(true);
    await until(() => missingReports.some((value) => value.indexOf('Browser unavailable:') === 0));
    assert.strictEqual(missingRenderer.visible, false, 'missing service cannot cover the error screen');
    let lateStarts = 0;
    lateServer = net.createServer((socket) => {
      latePeer = socket;
      let input = Buffer.alloc(0);
      socket.on('data', (data) => {
        input = Buffer.concat([input, data]);
        while (input.length >= 8 && input.length >= 8 + input.readUInt32LE(4)) {
          const length = input.readUInt32LE(4);
          const value = JSON.parse(input.slice(8, 8 + length).toString());
          input = input.slice(8 + length);
          if (value.op === 'start') lateStarts++;
          if (value.id) socket.write(json({ id: value.id, result: {} }));
        }
      });
      socket.write(json({ event: 'ready' }));
    });
    await new Promise((resolve) => lateServer.listen(latePath, resolve));
    await until(() => missingView.client.ready && missingRenderer.visible);
    assert.strictEqual(lateStarts, 0, 'a newly available service waits for renderer focus');
    missingView.rendererState({ onScreen: true, front: true });
    await until(() => lateStarts === 1 && missingView.started);
    console.log('Experimental web view: IPC, foreground, pixels, aspect, touch and controller order passed');
  } finally {
    if (view) view.close();
    if (missingView) missingView.close();
    if (unsupportedView) unsupportedView.close();
    if (peer) peer.destroy();
    if (latePeer) latePeer.destroy();
    if (lateServer) await new Promise((resolve) => lateServer.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    if (fs.existsSync(path.join(dir, 'missing.sock'))) fs.unlinkSync(path.join(dir, 'missing.sock'));
    if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
    fs.rmdirSync(dir);
  }
}

main().catch((error) => { console.error(error.stack); process.exitCode = 1; });
