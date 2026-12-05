'use strict';

const http = require('http');
const https = require('https');

const INVIDIOUS = [
  'https://inv.nadeko.net',
  'https://invidious.private.coffee',
  'https://inv.us.projectsegfau.lt'
];

const PIPED = [
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de',
  'https://api.piped.projectsegfau.lt',
  'https://pipedapi.reallyaweso.me',
  'https://pipedapi-libre.kavin.rocks'
];

function request(url, timeout) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.get(url, { headers: { 'user-agent': 'mgu-youtube/0.1' } }, (res) => {
      res.on('aborted', () => reject(new Error('response aborted')));
      res.on('error', reject);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error('HTTP ' + res.statusCode));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { reject(e); }
      });
    });
    req.setTimeout(timeout || 8000, () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
  });
}

async function tryAll(instances, makeUrl, normalize) {
  let lastError = null;
  for (const base of instances) {
    try {
      const data = await request(makeUrl(base), 8000);
      const normalized = normalize(data);
      if (normalized.length) return normalized;
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error('no public provider available');
}

function query(q) {
  return encodeURIComponent(q);
}

function textRequest(url, timeout) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.get(url, { headers: { 'user-agent': 'Mozilla/5.0 mgu-youtube/0.1' } }, (res) => {
      res.on('aborted', () => reject(new Error('response aborted')));
      res.on('error', reject);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error('HTTP ' + res.statusCode));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.setTimeout(timeout || 8000, () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
  });
}

async function publicWebSearch(text, limit) {
  const n = Math.max(1, Math.min(20, limit || 10));
  const html = await textRequest('https://www.youtube.com/results?search_query=' + encodeURIComponent(text), 10000);
  const start = html.search(/\bytInitialData\s*=\s*\{/);
  if (start < 0) throw new Error('YouTube search data unavailable');
  const open = html.indexOf('{', start);
  let end = open, depth = 0, quoted = false, escaped = false;
  for (; end < html.length; end++) {
    const c = html[end];
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) break;
  }
  if (depth !== 0) throw new Error('YouTube search data incomplete');
  const data = JSON.parse(html.slice(open, end + 1));
  const out = [];
  const seen = new Set();
  const stack = [data];
  const textOf = (value) => value && (value.simpleText || (value.runs || []).map((r) => r.text).join('')) || '';
  while (stack.length && out.length < n) {
    const value = stack.pop();
    if (!value || typeof value !== 'object') continue;
    const video = value.videoRenderer;
    if (video && /^[A-Za-z0-9_-]{11}$/.test(video.videoId || '') && !seen.has(video.videoId)) {
      const title = textOf(video.title);
      if (title) {
        seen.add(video.videoId);
        const thumbnails = video.thumbnail && video.thumbnail.thumbnails;
        out.push({ id: video.videoId, title, author: textOf(video.ownerText || video.longBylineText),
          duration: 0, thumbnail: thumbnails && thumbnails.length ? thumbnails[0].url : null, provider: 'public-web' });
      }
    } else {
      const children = Array.isArray(value) ? value : Object.keys(value).map((key) => value[key]);
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
  if (!out.length) throw new Error('no public search results');
  return out;
}

async function search(text, limit) {
  const n = Math.max(1, Math.min(20, limit || 10));
  try {
    return await tryAll(INVIDIOUS,
      (base) => base + '/api/v1/search?type=video&pretty=1&q=' + query(text),
      (data) => data.filter((v) => v.type === 'video').slice(0, n).map((v) => ({
        id: v.videoId,
        title: v.title,
        author: v.author,
        duration: v.lengthSeconds || 0,
        thumbnail: v.videoThumbnails && v.videoThumbnails.length ? v.videoThumbnails[0].url : null,
        provider: 'invidious'
      })));
  } catch (e) {
    try {
      return await tryAll(PIPED,
      (base) => base + '/search?q=' + query(text) + '&filter=videos',
      (data) => (data.items || []).slice(0, n).map((v) => ({
        id: v.url ? v.url.replace('/watch?v=', '') : v.videoId,
        title: v.title,
        author: v.uploaderName,
        duration: v.duration || 0,
        thumbnail: v.thumbnail,
        provider: 'piped'
      })));
    } catch (pipedError) {
      return publicWebSearch(text, n);
    }
  }
}

async function trending(limit) {
  const n = Math.max(1, Math.min(20, limit || 10));
  try {
    return await tryAll(INVIDIOUS,
      (base) => base + '/api/v1/trending?type=default',
      (data) => data.filter((v) => v.type === 'video').slice(0, n).map((v) => ({
        id: v.videoId, title: v.title, author: v.author, duration: v.lengthSeconds || 0,
        thumbnail: v.videoThumbnails && v.videoThumbnails.length ? v.videoThumbnails[0].url : null,
        provider: 'invidious'
      })));
  } catch (e) {
    try {
      return await tryAll(PIPED,
        (base) => base + '/trending?region=US',
        (data) => (data || []).slice(0, n).map((v) => ({
          id: v.url ? v.url.replace('/watch?v=', '') : v.videoId,
          title: v.title, author: v.uploaderName, duration: v.duration || 0,
          thumbnail: v.thumbnail, provider: 'piped'
        })));
    } catch (pipedError) {
      return publicWebSearch('trending YouTube', n);
    }
  }
}

async function streams(video) {
  if (video.provider === 'piped') {
    for (const base of PIPED) {
      try {
        const data = await request(base + '/streams/' + encodeURIComponent(video.id), 10000);
        const stream = (data.audioStreams || []).find((a) => a.url) || null;
        const muxed = (data.videoStreams || []).filter((v) => v.url && v.mimeType && v.mimeType.indexOf('mp4') >= 0 &&
          (v.videoOnly !== true || stream))
          .map((v) => Object.assign({}, v, { height: Number(String(v.quality || '').replace(/[^0-9]/g, '')) || 0 }))
          .sort((a, b) => b.height - a.height)[0];
        if (muxed && muxed.url) return {
          videoUrl: muxed.url,
          audioUrl: muxed.videoOnly === true && stream ? stream.url : null,
          muxed: muxed.videoOnly !== true
        };
      } catch (e) { /* Try the next provider. */ }
    }
  }

  if (video.provider === 'invidious' || video.provider === 'piped') {
    for (const base of INVIDIOUS) {
      try {
        const data = await request(base + '/api/v1/videos/' + encodeURIComponent(video.id), 10000);
        const muxed = (data.formatStreams || []).filter((v) => v.url)
          .sort((a, b) => (b.height || 0) - (a.height || 0))[0];
        if (muxed && muxed.url) return { videoUrl: muxed.url, muxed: true };
      } catch (e) { /* Try the next provider. */ }
    }
  }

  return { videoUrl: 'https://www.youtube.com/watch?v=' + encodeURIComponent(video.id) };
}

module.exports = { search, trending, streams };
