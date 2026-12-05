'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const Module = require('module');
const load = Module._load;
const events = [];
let app;
let view;
const control = () => {
  const c = new EventEmitter();
  c.getId = () => 1;
  c.updateResources = () => Promise.resolve();
  c.setValue = () => Promise.resolve();
  c.setRowCount = () => Promise.resolve();
  return c;
};
const controls = {
  youtubeHmiID8: control(), ST_YouTube_MGU: control(), youtubeStatus: control(),
  youtubeSearch: control(), youtubeList: control(), youtubePlay: control()
};
const rhmi = new EventEmitter();
rhmi.getByName = (name) => controls[name];
rhmi.mapEntryState = () => Promise.resolve();
rhmi.openEntryState = () => Promise.resolve();
const entry = { getDescription: () => ({ uuid: 'entry' }), init: () => Promise.resolve(),
  setAvailability: () => Promise.resolve() };
class OnlineApp extends EventEmitter {
  constructor() {
    super();
    app = this;
    this.rhmiApplication = rhmi;
    this.appDescription = { application: { entryPoints: [{ uuid: 'entry' }] } };
  }
  start() { process.nextTick(() => this.emit('initialized')); return Promise.resolve(); }
  initialized() { return Promise.resolve(); }
  getEntryPoints() { return [entry]; }
  getVisibilityData() { return { reason: 'ENTRY_POINT' }; }
  getLastExecutedEntryPointUuid() { return 'entry'; }
  registerActive() {}
}
class Renderer extends EventEmitter {
  connect() {}
  mode() {}
  place(box) { this.placement = box; }
  fps() {}
  claim() {}
  grab() {}
  close() {}
}
class WebView {
  constructor() { view = this; }
  connect() { events.push('connect'); }
  rendererReady(info) { events.push(['ready', info]); }
  setVisible(value) { events.push(['visible', value]); }
  rendererState(state) { events.push(['state', state]); }
  touch(phase, x, y) { events.push(['touch', phase, x, y]); }
  controller(event) { events.push(['controller', event]); }
  tick() { events.push('tick'); }
  close() { events.push('close'); }
}
process.env.MGU_YOUTUBE_WEB_EXPERIMENT = '1';
Module._load = function (name, parent, main) {
  if (name === 'oap-sdk/src/core/OnlineApp.js') return OnlineApp;
  if (name === 'oap-sdk/src/logging/logging') return { getSDKLogger: () => ({ warn() {}, error() {} }) };
  if (name === './mgu_render_client.js') return { RenderClient: Renderer, videoOp: () => [] };
  if (name === './web_view.js') return WebView;
  if (name === './player.js') return { Player: class { close() {} } };
  if (name === './provider.js') return { trending: () => { throw new Error('native mode must not start'); } };
  if (name === 'http') return { createServer: () => { throw new Error('phone server must not start'); } };
  return load.call(this, name, parent, main);
};
require('../src/app');
Module._load = load;
delete process.env.MGU_YOUTUBE_WEB_EXPERIMENT;

(async () => {
  await new Promise((resolve) => setImmediate(resolve));
  assert(view);
  assert(events.includes('connect'));
  assert(events.some((e) => Array.isArray(e) && e[0] === 'visible' && e[1] === true));
  app.gpu.emit('ready', { w: 2880, h: 960 },
    { modes: ['layer'], pixmap: true, frontGate: true, appArea: { x: 0, y: 76, w: 2880, h: 764 } });
  app.gpu.emit('state', { front: true, onScreen: true });
  app.gpu.emit('touch', 'down', 5, 6);
  app.gpu.emit('ccu', { knob: 3 });
  app.gpu.emit('tick');
  app.emit('changeVisibility', { visible: false });
  assert(events.some((e) => Array.isArray(e) && e[0] === 'state'));
  assert(events.some((e) => Array.isArray(e) && e[0] === 'ready'));
  assert(events.some((e) => Array.isArray(e) && e[0] === 'touch'));
  assert(events.some((e) => Array.isArray(e) && e[0] === 'controller'));
  assert(events.includes('tick'));
  assert(events.some((e) => Array.isArray(e) && e[0] === 'visible' && e[1] === false));
  events.length = 0;
  app.gpu.emit('close');
  assert(events.some((e) => Array.isArray(e) && e[0] === 'visible' && e[1] === false),
    'renderer disconnection disables the browser');
  events.length = 0;
  app.gpu.emit('closed');
  assert(events.some((e) => Array.isArray(e) && e[0] === 'visible' && e[1] === false),
    'renderer close request disables the browser');
  app.shutdown();
  assert(events.includes('close'));
  console.log('Experimental web startup and lifecycle passed');
})().catch((error) => { console.error(error.stack); process.exitCode = 1; });
