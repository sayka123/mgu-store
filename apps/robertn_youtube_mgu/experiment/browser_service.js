'use strict';

const net = require('net');

const MAX_JSON = 512 * 1024;
const MAX_FRAME = 1280 * 720 * 4;
const MAX_QUEUED = 2 * 1024 * 1024;

// The caller must supply a kernel-backed peer UID reader and a sandboxed
// browser implementation. This module does not install or start a service.
function createService(options) {
  if (!options || !Number.isInteger(options.appUid) || options.appUid <= 0 ||
      typeof options.peerUid !== 'function' || typeof options.createBrowser !== 'function' ||
      typeof options.report !== 'function') throw new Error('Verified browser service configuration required');

  let owner = null;
  let allowed = false;
  let generation = 0;
  let lifecycle = 0;
  let startup = Promise.resolve();
  let lastState = 0;
  let previous = null;
  let pendingFrame = null;
  let closed = false;
  const now = () => {
    const time = process.hrtime();
    return time[0] * 1000 + time[1] / 1000000;
  };
  const gate = { check: () => ({ allowed: allowed && now() - lastState < 1500 }) };
  const browser = options.createBrowser(gate);
  if (!browser || typeof browser.on !== 'function' || typeof browser.stop !== 'function' ||
      typeof browser.destroy !== 'function') throw new Error('Invalid browser implementation');

  function send(type, parts) {
    if (!owner || owner.destroyed) return false;
    const length = parts.reduce((total, part) => total + part.length, 0);
    const header = Buffer.alloc(8);
    header.writeUInt32LE(type, 0);
    header.writeUInt32LE(length, 4);
    owner.cork();
    owner.write(header);
    parts.forEach((part) => owner.write(part));
    owner.uncork();
    return true;
  }

  function json(value) {
    const body = Buffer.from(JSON.stringify(value));
    if (body.length > MAX_JSON) throw new Error('Browser response too large');
    return send(1, [body]);
  }

  function stop(reason) {
    const wasAllowed = allowed;
    lifecycle++;
    allowed = false;
    previous = null;
    pendingFrame = null;
    if (wasAllowed) browser.stop(reason);
  }

  function publish(frame) {
    if (!owner || !gate.check().allowed) return;
    if (!frame || !Number.isInteger(frame.width) || !Number.isInteger(frame.height) ||
        frame.width < 1 || frame.height < 1 || frame.width > 1280 || frame.height > 720 ||
        !Buffer.isBuffer(frame.rgba) || frame.rgba.length !== frame.width * frame.height * 4 ||
        frame.rgba.length > MAX_FRAME) {
      options.report('Invalid browser frame');
      stop('Invalid browser frame');
      return;
    }
    if (owner.bufferSize > MAX_QUEUED) {
      pendingFrame = { width: frame.width, height: frame.height, rgba: Buffer.from(frame.rgba) };
      return;
    }
    pendingFrame = null;
    const stride = frame.width * 4;
    let first = 0;
    let end = frame.height;
    if (previous && previous.width === frame.width && previous.height === frame.height &&
        previous.generation === generation) {
      while (first < end && frame.rgba.compare(previous.rgba, first * stride, (first + 1) * stride,
        first * stride, (first + 1) * stride) === 0) first++;
      if (first === end) return;
      while (end > first && frame.rgba.compare(previous.rgba, (end - 1) * stride, end * stride,
        (end - 1) * stride, end * stride) === 0) end--;
    }
    const header = Buffer.alloc(20);
    [generation, frame.width, frame.height, first, end - first]
      .forEach((value, index) => header.writeUInt32LE(value, index * 4));
    if (send(2, [header, Buffer.from(frame.rgba.slice(first * stride, end * stride))])) {
      previous = { width: frame.width, height: frame.height, generation,
        rgba: Buffer.from(frame.rgba) };
    }
  }

  browser.on('frame', publish);
  ['started', 'blocked', 'fault', 'navigation', 'navigationState', 'input', 'media'].forEach((event) => {
    browser.on(event, (value) => {
      if (event === 'blocked' || event === 'navigation') {
        previous = null;
        pendingFrame = null;
      }
      if (!owner) return;
      try {
        json({ event, value: event === 'fault' ? String(value && value.message || value) : value });
      } catch (error) {
        options.report('Browser event failed: ' + error.message);
        owner.destroy();
      }
    });
  });

  function handle(message, socket) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      socket.destroy();
      return;
    }
    if (message.op === 'state') {
      if (typeof message.allowed !== 'boolean' || !Number.isInteger(message.generation) ||
          message.generation < 0 || message.generation > 0xffffffff || message.frames !== 2) {
        socket.destroy();
        return;
      }
      if (!message.allowed && allowed) stop('Application not in foreground');
      if (generation !== message.generation) {
        lifecycle++;
        previous = null;
        pendingFrame = null;
      }
      generation = message.generation;
      allowed = message.allowed;
      lastState = now();
      return;
    }
    if (message.op === 'keyframe') {
      previous = null;
      return;
    }
    if (!Number.isInteger(message.id) || message.id <= 0) {
      socket.destroy();
      return;
    }
    const requestGeneration = generation;
    const requestLifecycle = lifecycle;
    const current = () => !closed && owner === socket && generation === requestGeneration &&
      lifecycle === requestLifecycle && gate.check().allowed;
    const work = Promise.resolve().then(() => {
      if (owner !== socket || generation !== requestGeneration || lifecycle !== requestLifecycle) {
        throw new Error('Browser request expired');
      }
      if (!gate.check().allowed) throw new Error('Browser is not in the foreground');
      switch (message.op) {
        case 'start':
          if (message.url !== 'https://www.youtube.com/' &&
              message.url !== 'https://www.youtube.com/?hl=tr') throw new Error('Unsupported start URL');
          const resize = message.width !== undefined || message.height !== undefined;
          if (resize && (!Number.isInteger(message.width) || message.width < 640 || message.width > 1280 ||
              !Number.isInteger(message.height) || message.height < 200 || message.height > 720 ||
              typeof browser.resize !== 'function')) throw new Error('Unsupported browser display size');
          // A cancelled startup must settle before a replacement can start.
          const next = startup.then(() => {
            if (!current()) throw new Error('Browser request expired');
            return Promise.resolve().then(() => browser.start(message.url)).then((result) => {
              if (!current()) throw new Error('Browser request expired');
              return resize ? browser.resize(message.width, message.height, 100) : result;
            }).then((result) => {
              if (!current()) throw new Error('Browser request expired');
              return result;
            }).then((result) => result, (error) => {
              if (closed) throw error;
              return Promise.resolve()
                .then(() => browser.stop(current() ? 'Browser start failed' : 'Browser request expired'))
                .then(() => { throw error; });
            });
          });
          startup = next.then(() => {}, () => {});
          return next;
        case 'tap': return browser.tap(message.x, message.y, message.options);
        case 'scroll': return browser.scroll(message.delta, message.options);
        case 'pageFocus': return browser.focusPage(message.delta);
        case 'pagePress': return browser.pressPage();
        case 'fullscreen':
          if (typeof browser.mediaAction !== 'function') throw new Error('Fullscreen is unavailable');
          return browser.mediaAction('fullscreen');
        case 'exitFullscreen':
          if (typeof browser.mediaAction !== 'function') throw new Error('Fullscreen is unavailable');
          return browser.mediaAction('exit');
        case 'back': return browser.back();
        case 'text': return browser.text(message.text, message.options);
        case 'stop':
          lifecycle++;
          return browser.stop('Application requested stop');
        default: throw new Error('Unsupported browser operation');
      }
    });
    work.then((result) => {
      if (owner === socket && generation === requestGeneration) json({ id: message.id, result: result || {} });
    }, (error) => {
      if (owner === socket && generation === requestGeneration) {
        json({ id: message.id, error: String(error && error.message || error) });
      }
    }).catch((error) => {
      options.report('Browser response failed: ' + error.message);
      socket.destroy();
    });
  }

  const server = net.createServer((socket) => {
    let uid;
    try { uid = options.peerUid(socket); }
    catch (error) {
      options.report('Browser peer authentication failed: ' + error.message);
      socket.destroy();
      return;
    }
    if (uid !== options.appUid || owner || closed) {
      options.report('Browser peer refused');
      socket.destroy();
      return;
    }
    owner = socket;
    let input = Buffer.alloc(0);
    socket.on('error', (error) => options.report('Browser connection failed: ' + error.message));
    socket.on('drain', () => {
      if (owner === socket && pendingFrame) publish(pendingFrame);
    });
    socket.on('close', () => {
      if (owner !== socket) return;
      owner = null;
      stop('Application disconnected');
    });
    socket.on('data', (data) => {
      input = Buffer.concat([input, data]);
      while (input.length >= 8) {
        const type = input.readUInt32LE(0);
        const length = input.readUInt32LE(4);
        if (type !== 1 || !length || length > MAX_JSON) {
          socket.destroy();
          return;
        }
        if (input.length < 8 + length) return;
        let value;
        try { value = JSON.parse(input.slice(8, 8 + length).toString('utf8')); }
        catch (error) {
          socket.destroy();
          return;
        }
        input = input.slice(8 + length);
        handle(value, socket);
        if (socket.destroyed) return;
      }
    });
    json({ event: 'ready' });
  });
  server.on('error', (error) => options.report('Browser listener failed: ' + error.message));
  const watchdog = setInterval(() => {
    if (allowed && !gate.check().allowed) stop('Application heartbeat expired');
  }, 100);

  return {
    listen(socketPath, callback) {
      if (closed) throw new Error('Browser service closed');
      if (typeof socketPath !== 'string' || socketPath[0] !== '/') throw new Error('Absolute socket path required');
      server.listen(socketPath, callback);
    },
    close(callback) {
      if (closed) return;
      closed = true;
      clearInterval(watchdog);
      stop('Browser service closed');
      if (owner) owner.destroy();
      browser.destroy();
      if (server.listening) server.close(callback);
      else if (callback) callback();
    }
  };
}

module.exports = createService;
