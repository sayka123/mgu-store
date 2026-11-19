'use strict';

const net = require('net');
const EventEmitter = require('events');

const JSON_LIMIT = 512 * 1024;
const FRAME_LIMIT = 4 * 1024 * 1024;

// Experimental mgu-browser-compatible IPC. This uses a separate socket so it
// cannot claim the ID7 browser's service or its application identity.
class WebClient extends EventEmitter {
  constructor(socketPath) {
    super();
    this.socketPath = socketPath || '/var/opt/mgu-youtube-browser/data/backend.sock';
    this.socket = null;
    this.ready = false;
    this.allowed = false;
    this.generation = 1;
    this.nextId = 0;
    this.pending = new Map();
    this.header = Buffer.alloc(8);
    this.headerAt = 0;
    this.body = null;
    this.surface = null;
  }

  connect() {
    if (this.socket) throw new Error('Browser connection already exists');
    this.headerAt = 0;
    this.body = null;
    const socket = this.socket = net.createConnection(this.socketPath);
    socket.on('connect', () => this.state());
    socket.on('data', (data) => this.receive(data));
    socket.on('error', (error) => this.emit('failure', error));
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.ready = false;
      this.surface = null;
      clearInterval(this.heartbeat);
      this.rejectPending(new Error('Browser service disconnected'));
      this.emit('disconnected');
    });
    this.heartbeat = setInterval(() => this.state(), 300);
  }

  setAllowed(value) {
    const allowed = value === true;
    if (this.allowed !== allowed) {
      this.allowed = allowed;
      this.generation = (this.generation + 1) >>> 0;
      this.surface = null;
      if (!allowed) this.rejectPending(new Error('Browser is not in the foreground'));
    }
    this.state();
  }

  state() {
    if (this.socket && !this.socket.connecting && !this.socket.destroyed) {
      try {
        this.write({ op: 'state', allowed: this.allowed, generation: this.generation, frames: 2 });
      } catch (error) {
        this.socket.destroy(error);
      }
    }
  }

  write(value) {
    if (!this.socket || this.socket.connecting || this.socket.destroyed) {
      throw new Error('Browser service is unavailable');
    }
    if (this.socket.bufferSize > FRAME_LIMIT) throw new Error('Browser service is busy');
    const body = Buffer.from(JSON.stringify(value));
    if (body.length > JSON_LIMIT) throw new Error('Browser request is too large');
    const header = Buffer.alloc(8);
    header.writeUInt32LE(1, 0);
    header.writeUInt32LE(body.length, 4);
    this.socket.write(Buffer.concat([header, body]));
  }

  request(op, args) {
    if (!this.ready || !this.socket) return Promise.reject(new Error('Browser service is unavailable'));
    if (!this.allowed && op !== 'stop') return Promise.reject(new Error('Browser is not in the foreground'));
    if (this.pending.size >= 64) return Promise.reject(new Error('Too many browser requests'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Browser request timed out'));
      }, op === 'start' ? 30000 : 15000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write(Object.assign({}, args || {}, { id, op }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  receive(data) {
    let at = 0;
    while (at < data.length) {
      if (!this.body) {
        const n = Math.min(8 - this.headerAt, data.length - at);
        data.copy(this.header, this.headerAt, at, at + n);
        at += n;
        this.headerAt += n;
        if (this.headerAt < 8) return;
        this.type = this.header.readUInt32LE(0);
        const length = this.header.readUInt32LE(4);
        const limit = this.type === 1 ? JSON_LIMIT : FRAME_LIMIT;
        if ((this.type !== 1 && this.type !== 2) || !length || length > limit) {
          this.socket.destroy(new Error('Invalid browser message'));
          return;
        }
        this.body = Buffer.allocUnsafe(length);
        this.bodyAt = 0;
      }
      const n = Math.min(this.body.length - this.bodyAt, data.length - at);
      data.copy(this.body, this.bodyAt, at, at + n);
      at += n;
      this.bodyAt += n;
      if (this.bodyAt !== this.body.length) continue;
      const body = this.body;
      const type = this.type;
      this.body = null;
      this.headerAt = 0;
      if (type === 2) this.frame(body);
      else {
        let value;
        try { value = JSON.parse(body.toString('utf8')); }
        catch (error) {
          this.socket.destroy(new Error('Invalid browser JSON'));
          return;
        }
        this.message(value);
      }
      if (!this.socket || this.socket.destroyed) return;
    }
  }

  message(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      this.socket.destroy(new Error('Invalid browser message'));
      return;
    }
    if (Number.isInteger(value.id)) {
      const pending = this.pending.get(value.id);
      if (!pending) return;
      this.pending.delete(value.id);
      clearTimeout(pending.timer);
      if (value.error) pending.reject(new Error(String(value.error)));
      else pending.resolve(value.result);
    } else if (value.event === 'ready') {
      this.ready = true;
      this.emit('ready');
    } else if (typeof value.event === 'string') {
      this.emit('browserEvent', value.event, value.value);
    }
  }

  frame(body) {
    if (!this.allowed) return;
    if (body.length < 20) {
      this.socket.destroy(new Error('Invalid browser frame'));
      return;
    }
    if (body.readUInt32LE(0) !== this.generation) return;
    const width = body.readUInt32LE(4);
    const height = body.readUInt32LE(8);
    const y = body.readUInt32LE(12);
    const rows = body.readUInt32LE(16);
    if (!width || !height || width > 1280 || height > 720 || !rows ||
        y + rows > height || body.length !== 20 + width * rows * 4) {
      this.socket.destroy(new Error('Invalid browser frame'));
      return;
    }
    if (y === 0 && rows === height) {
      this.surface = { width, height, rgba: Buffer.from(body.slice(20)) };
    } else {
      if (!this.surface || this.surface.width !== width || this.surface.height !== height) {
        this.write({ op: 'keyframe' });
        return;
      }
      body.copy(this.surface.rgba, y * width * 4, 20);
    }
    this.emit('frame', { width, height, rgba: this.surface.rgba, y, rows });
  }

  rejectPending(error) {
    this.pending.forEach((pending) => {
      clearTimeout(pending.timer);
      pending.reject(error);
    });
    this.pending.clear();
  }

  close() {
    clearInterval(this.heartbeat);
    this.setAllowed(false);
    this.rejectPending(new Error('Browser service closed'));
    if (this.socket) this.socket.destroy();
  }
}

module.exports = WebClient;
