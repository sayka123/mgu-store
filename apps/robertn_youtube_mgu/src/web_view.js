'use strict';

const WebClient = require('./web_client.js');
const { imageOp } = require('./mgu_render_client.js');

// The renderer reports on-screen status only after it draws a first frame.
const EMPTY_FRAME = new Uint32Array([1, 0]);

class WebView {
  constructor(gpu, report, options) {
    this.gpu = gpu;
    this.report = report;
    this.client = new WebClient(options && options.socketPath);
    this.retryMs = options && options.retryMs || 2000;
    this.visible = false;
    this.requestedVisible = false;
    this.supported = null;
    this.front = false;
    this.onScreen = false;
    this.starting = false;
    this.started = false;
    this.epoch = 0;
    this.frame = null;
    this.pointer = null;
    this.lastKnob = null;
    this.lastPress = false;
    this.lastTilt = null;
    this.actions = Promise.resolve();
    this.pendingActions = 0;
    this.fullscreenAttempted = false;
    this.fullscreen = false;
    this.client.on('ready', () => {
      if (this.closed) return;
      this.connectionFailed = false;
      this.setVisible(this.requestedVisible);
    });
    this.client.on('failure', (error) => {
      if (this.closed) return;
      const firstFailure = !this.connectionFailed;
      this.connectionFailed = true;
      this.setVisible(this.requestedVisible);
      if (firstFailure) this.fail(error);
    });
    this.client.on('disconnected', () => {
      if (this.closed) return;
      this.started = false;
      this.frame = null;
      this.setVisible(this.requestedVisible);
      if (!this.connectionFailed) this.report('Browser service disconnected');
      this.scheduleReconnect();
    });
    this.client.on('browserEvent', (event, value) => {
      if (event === 'blocked') {
        this.started = false;
        this.frame = null;
        this.setVisible(false);
        this.report('Browser stopped: ' + String(value || 'unavailable'));
      } else if (event === 'fault') this.fail(new Error(String(value)));
      else if (event === 'navigation') {
        this.fullscreenAttempted = false;
        this.fullscreen = false;
      } else if (event === 'media' && value) {
        this.fullscreen = value.fullscreen === true;
        if (value.playing && value.playerMode && !value.paused && !value.fullscreen &&
            !this.fullscreenAttempted && this.client.allowed) {
          this.fullscreenAttempted = true;
          this.action('fullscreen');
        }
      }
    });
    this.client.on('frame', (frame) => this.render(frame));
  }

  connect() {
    this.connectEnabled = true;
    if (!this.closed && !this.client.socket) this.client.connect();
  }

  scheduleReconnect() {
    if (this.closed || !this.connectEnabled || !this.requestedVisible || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.closed && this.requestedVisible && !this.client.socket) this.client.connect();
    }, this.retryMs);
  }

  setVisible(value) {
    const wasVisible = this.visible;
    this.requestedVisible = value === true;
    if (!this.requestedVisible) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.visible = this.requestedVisible && this.supported === true &&
      this.client.ready && !this.connectionFailed;
    if (!this.visible) {
      this.frame = null;
      this.front = false;
      this.onScreen = false;
      this.gpu.show(false);
    } else {
      if (!wasVisible) this.gpu.frameWords(EMPTY_FRAME);
      this.gpu.show(true);
    }
    this.updateGate();
    if (this.requestedVisible && !this.client.socket) this.scheduleReconnect();
  }

  rendererReady(info) {
    this.supported = !!(info && info.pixmap && info.frontGate);
    if (!this.supported) {
      this.setVisible(false);
      this.report('Browser requires renderer pixmap and foreground support');
    } else if (this.requestedVisible) this.setVisible(true);
  }

  rendererState(state) {
    if (!this.visible) return;
    this.front = !!(state && state.front);
    this.onScreen = !!(state && state.onScreen);
    this.updateGate();
  }

  updateGate() {
    const allowed = this.visible && this.front && this.onScreen;
    if (this.client.allowed !== allowed) {
      this.epoch++;
      this.pointer = null;
      this.lastKnob = null;
      this.lastPress = false;
      this.lastTilt = null;
      if (!allowed) {
        this.started = false;
        this.frame = null;
        this.fullscreenAttempted = false;
        this.fullscreen = false;
      }
      this.client.setAllowed(allowed);
    }
    if (!allowed || !this.client.ready || this.started || this.starting) return;
    const epoch = this.epoch;
    const box = this.gpu.placement;
    if (!box || !isFinite(box.w) || !isFinite(box.h) || box.w <= 0 || box.h <= 0) {
      this.fail(new Error('Browser display area is unavailable'));
      return;
    }
    const scale = Math.min(1280 / box.w, 720 / box.h);
    const width = Math.max(640, Math.round(box.w * scale));
    const height = Math.max(200, Math.round(box.h * scale));
    this.starting = true;
    this.client.request('start', { url: 'https://www.youtube.com/?hl=tr', width, height }).then(() => {
      if (this.epoch === epoch && this.client.allowed) this.started = true;
    }, (error) => {
      if (this.epoch === epoch) {
        this.setVisible(false);
        this.fail(error);
      }
    }).then(() => {
      this.starting = false;
      if (this.epoch !== epoch) this.updateGate();
    });
  }

  fail(error) {
    this.report('Browser unavailable: ' + error.message);
  }

  render(frame) {
    if (!this.client.allowed || !this.gpu.placement) return;
    if (!this.frame || this.frame.width !== frame.width || this.frame.height !== frame.height) {
      this.gpu.pixmap(1, frame.width, frame.height, 'rgba', 'linear');
    }
    this.frame = frame;
    this.gpu.pixels(1, [{ x: 0, y: frame.y, w: frame.width, h: frame.rows }], frame.rgba);
  }

  tick() {
    if (!this.visible || !this.gpu.placement) return;
    if (!this.client.allowed || !this.frame) {
      this.gpu.frameWords(EMPTY_FRAME);
      return;
    }
    const box = this.frameBox();
    this.gpu.frameWords(imageOp(1, box.x, box.y, box.w, box.h, 0));
  }

  frameBox() {
    const box = this.gpu.placement;
    const scale = Math.min(box.w / this.frame.width, box.h / this.frame.height);
    const w = this.frame.width * scale;
    const h = this.frame.height * scale;
    return { x: (box.w - w) / 2, y: (box.h - h) / 2, w, h };
  }

  action(op, args) {
    if (!this.client.allowed) return;
    if (this.pendingActions >= 32) {
      this.report('Browser input queue is full');
      return;
    }
    const epoch = this.epoch;
    this.pendingActions++;
    this.actions = this.actions.then(() => {
      if (epoch !== this.epoch || !this.client.allowed) return;
      return this.client.request(op, args);
    }).catch((error) => {
      if (epoch === this.epoch) this.fail(error);
    }).then(() => { this.pendingActions--; });
  }

  touch(phase, x, y) {
    if (!this.client.allowed || !this.frame || !this.gpu.placement) return;
    const box = this.frameBox();
    if (phase === 'down' && (x < box.x || x >= box.x + box.w || y < box.y || y >= box.y + box.h)) return;
    const point = { x: Math.max(0, Math.min(this.frame.width - 1, (x - box.x) * this.frame.width / box.w)),
      y: Math.max(0, Math.min(this.frame.height - 1, (y - box.y) * this.frame.height / box.h)) };
    if (phase === 'down') this.pointer = { x: point.x, y: point.y, lastY: point.y, dragged: false };
    else if (phase === 'move' && this.pointer) {
      const pointer = this.pointer;
      if (Math.abs(point.x - pointer.x) > 8 || Math.abs(point.y - pointer.y) > 8) pointer.dragged = true;
      if (pointer.dragged) this.action('scroll', { delta: pointer.lastY - point.y, options: { x: pointer.x, y: pointer.y } });
      pointer.lastY = point.y;
    } else if (phase === 'up' && this.pointer) {
      if (!this.pointer.dragged) this.action('tap', point);
      this.pointer = null;
    } else if (phase === 'cancel') this.pointer = null;
  }

  controller(event) {
    if (!this.client.allowed || !event) return;
    if (Number(event.press) === 15 && Number(event.tilt) === 15) return;
    const knob = Number(event.knob);
    if (Number.isInteger(knob) && this.lastKnob !== null) {
      const delta = ((knob - this.lastKnob + 32768) & 65535) - 32768;
      if (delta && Math.abs(delta) <= 16) this.action('pageFocus', { delta });
    }
    if (Number.isInteger(knob)) this.lastKnob = knob;
    const down = event.press === 1 || event.press === 2;
    if (down && !this.lastPress) this.action('pagePress');
    this.lastPress = down;
    const directions = { 1: 'up', 2: 'up', 4: 'right', 5: 'right',
      7: 'down', 8: 'down', 10: 'left', 11: 'left' };
    const tilt = directions[Number(event.tilt)] || null;
    if (tilt !== this.lastTilt) {
      if (tilt === 'left') this.action(this.fullscreen ? 'exitFullscreen' : 'back');
      else if (tilt === 'up') this.action('scroll', { delta: -220 });
      else if (tilt === 'down') this.action('scroll', { delta: 220 });
    }
    this.lastTilt = tilt;
  }

  close() {
    this.closed = true;
    this.visible = false;
    this.epoch++;
    clearTimeout(this.retryTimer);
    this.client.close();
    this.gpu.show(false);
  }
}

module.exports = WebView;
