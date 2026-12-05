'use strict';

const assert = require('assert');
const EventEmitter = require('events');
const Module = require('module');
const originalLoad = Module._load;
const extractors = [];
const processes = [];
let closedFiles = 0;
const mockFs = {
  constants: { O_CREAT: 1, O_TRUNC: 2, O_RDWR: 4 },
  existsSync: () => true,
  openSync: () => 99,
  writeSync: () => { throw new Error('shared memory full'); },
  closeSync: () => { closedFiles++; }
};

function child() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = () => { proc.killed = true; };
  return proc;
}

Module._load = function (request, parent, isMain) {
  if (parent && /[/\\]src[/\\]player\.js$/.test(parent.filename)) {
    if (request === 'fs') return mockFs;
    if (request === 'child_process') return {
      execFile: (executable, args, options, callback) => {
        const proc = child();
        extractors.push({ proc, callback });
        return proc;
      },
      spawn: () => {
        const proc = child();
        processes.push(proc);
        return proc;
      }
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const { Player } = require('../src/player');
Module._load = originalLoad;

async function main() {
  const player = new Player({});
  const first = player.resolveInput('https://www.youtube.com/watch?v=abcdefghijk').catch(() => {});
  player.stop();
  const second = player.resolveInput('https://www.youtube.com/watch?v=lmnopqrstuv').catch(() => {});
  extractors[0].callback(new Error('stopped'));
  await first;
  assert.strictEqual(player.extractor, extractors[1].proc, 'old extractor completion preserves the current process');
  player.stop();
  assert.strictEqual(extractors[1].proc.killed, true, 'stop terminates the current extractor');
  extractors[1].callback(new Error('stopped'));
  await second;

  player.width = 16;
  player.height = 16;
  let written = 0;
  player.writeFrame = () => { written++; };
  player.launchFfmpeg({ videoUrl: 'https://example.test/first' });
  player.stop();
  player.launchFfmpeg({ videoUrl: 'https://example.test/second' });
  processes[0].stdout.emit('data', Buffer.alloc(16 * 16 * 3));
  assert.strictEqual(written, 0, 'old ffmpeg output is ignored after a restart');
  processes[1].stdout.emit('data', Buffer.alloc(16 * 16 * 3));
  assert.strictEqual(written, 1, 'current ffmpeg output remains active');
  player.stop();

  let failure;
  player.onError = (error) => { failure = error; };
  player.writeFrame = () => { throw new Error('shared memory full'); };
  player.launchFfmpeg({ videoUrl: 'https://example.test/third' });
  processes[2].stdout.emit('data', Buffer.alloc(16 * 16 * 3));
  assert(failure && /shared memory full/.test(failure.message), 'frame write errors reach the UI');
  assert.strictEqual(processes[2].killed, true, 'frame write errors stop playback');

  assert.throws(() => player.start('https://example.test/video', 16, 16), /shared memory full/);
  assert.strictEqual(closedFiles, 1, 'failed frame-header initialization closes its file');
  assert.strictEqual(player.fd, null);
  console.log('player: cancelled extractor and stale ffmpeg output passed');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
