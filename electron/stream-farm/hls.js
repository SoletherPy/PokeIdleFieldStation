'use strict';

// Lowest-quality enforcement for HLS live streams. Twitch (usher.ttvnw.net) and Kick (Amazon
// IVS, *.playback.live-video.net) hand the player a master playlist that lists every rendition;
// the stream farm rewrites that playlist so the player only ever sees the smallest video
// rendition. The player then has nothing better to switch to, whatever its own ABR logic or
// saved quality preference says.

const MASTER_PLAYLIST_URL_PATTERNS = Object.freeze([
  '*://usher.ttvnw.net/api/channel/hls/*.m3u8*',
  // Twitch's player moved to the v2 usher endpoint (seen 2026-12); VODs use /vod/ and stay out.
  '*://usher.ttvnw.net/api/v2/channel/hls/*.m3u8*',
  '*://*.playback.live-video.net/api/video/v1/*.m3u8*',
]);

function parseAttributeList(line) {
  const attributes = {};
  const trimmed = String(line).trim();
  const body = trimmed.slice(trimmed.indexOf(':') + 1);
  const pattern = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let match;
  while ((match = pattern.exec(body))) {
    const raw = match[2];
    attributes[match[1]] = raw.startsWith('"') ? raw.slice(1, -1) : raw;
  }
  return attributes;
}

function resolvePlaylistUri(uri, baseUrl) {
  if (!uri || !baseUrl) return uri;
  try {
    const parsedBase = new URL(baseUrl);
    if (!/^https?:$/i.test(parsedBase.protocol)) return uri;
    return new URL(uri, parsedBase).toString();
  } catch {
    return uri;
  }
}

function isMasterPlaylist(text) {
  return typeof text === 'string' && text.trimStart().startsWith('#EXTM3U') && text.includes('#EXT-X-STREAM-INF');
}

/**
 * Keeps only the lowest video rendition of an HLS master playlist.
 * Audio-only renditions are never chosen while a video rendition exists, because the
 * platforms only count viewers whose video is playing.
 * Returns null when the text is not a master playlist (media playlists pass through).
 */
function rewriteMasterPlaylist(text, baseUrl = null) {
  if (!isMasterPlaylist(text)) return null;
  const lines = String(text).split(/\r?\n/);
  const header = [];
  const media = [];
  const variants = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      let uriIndex = index + 1;
      while (uriIndex < lines.length && (!lines[uriIndex].trim() || (lines[uriIndex].startsWith('#') && !lines[uriIndex].startsWith('#EXT-X-STREAM-INF')))) {
        uriIndex += 1;
      }
      if (uriIndex >= lines.length || lines[uriIndex].startsWith('#EXT-X-STREAM-INF')) {
        index = uriIndex - 1;
        continue;
      }
      const uri = lines[uriIndex].trim();
      if (!uri) {
        index = uriIndex;
        continue;
      }
      const attrs = parseAttributeList(line);
      const resolution = /^(\d+)x(\d+)$/.exec(attrs.RESOLUTION || '');
      const audioCodecOnly = Boolean(attrs.CODECS) && !/avc1|avc3|hev1|hvc1|vp09|vp8|vp9|av01/i.test(attrs.CODECS);
      variants.push({
        line,
        uri,
        attrs,
        width: resolution ? Number(resolution[1]) : 0,
        height: resolution ? Number(resolution[2]) : 0,
        bandwidth: Number(attrs.BANDWIDTH) || Number.MAX_SAFE_INTEGER,
        audioOnly: !resolution && (/audio/i.test(`${attrs.VIDEO || ''} ${uri}`) || audioCodecOnly),
      });
      index = uriIndex;
    } else if (line.startsWith('#EXT-X-MEDIA')) {
      media.push({ line, attrs: parseAttributeList(line) });
    } else if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF')) {
      continue;
    } else if (line.trim()) {
      header.push(line);
    }
  }
  if (!variants.length) return null;

  const videoVariants = variants.filter((variant) => variant.height > 0);
  const pool = videoVariants.length ? videoVariants : variants.filter((variant) => !variant.audioOnly);
  const candidates = pool.length ? pool : variants;
  const chosen = [...candidates].sort((left, right) => (
    left.height - right.height || left.bandwidth - right.bandwidth
  ))[0];

  // Keep the rendition groups the chosen variant references (Twitch lists one VIDEO group
  // per quality; IVS may reference AUDIO groups) and drop the rest.
  const referencedGroups = new Set(
    ['VIDEO', 'AUDIO', 'SUBTITLES', 'CLOSED-CAPTIONS']
      .map((key) => chosen.attrs[key])
      .filter((value) => value && value !== 'NONE'),
  );
  const keptMedia = media
    .filter((entry) => referencedGroups.has(entry.attrs['GROUP-ID']))
    .map((entry) => {
      if (!baseUrl || !entry.attrs.URI) return entry.line;
      const resolved = resolvePlaylistUri(entry.attrs.URI, baseUrl);
      return entry.line.replace(/URI="([^"]*)"/, () => `URI="${resolved}"`);
    });
  const chosenUri = resolvePlaylistUri(chosen.uri, baseUrl);

  const output = [
    ...header,
    ...keptMedia,
    chosen.line,
    chosenUri,
    '',
  ].join('\n');

  return {
    text: output,
    variantCount: variants.length,
    chosen: {
      width: chosen.width,
      height: chosen.height,
      bandwidth: chosen.bandwidth === Number.MAX_SAFE_INTEGER ? null : chosen.bandwidth,
      name: chosen.attrs.VIDEO || (chosen.height ? `${chosen.height}p` : 'lowest'),
    },
  };
}

module.exports = {
  MASTER_PLAYLIST_URL_PATTERNS,
  parseAttributeList,
  isMasterPlaylist,
  rewriteMasterPlaylist,
};
