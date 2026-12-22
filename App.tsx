import { StatusBar } from 'expo-status-bar';
import {
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioPlayer,
  useAudioPlayerStatus,
  useAudioPlaylist,
  useAudioPlaylistStatus,
} from 'expo-audio';
import * as DocumentPicker from 'expo-document-picker';
import { Directory, File, Paths } from 'expo-file-system';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as MediaLibrary from 'expo-media-library';
import { VideoView, useVideoPlayer } from 'expo-video';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Image,
  Platform,
  Pressable,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

type MediaKind = 'audio' | 'video';
type MediaFile = {
  uri: string;
  name: string;
  kind: MediaKind;
  size?: number;
  addedAt?: number;
  artworkUri?: string;
  title?: string;
  artist?: string;
  album?: string;
};
type Filter = 'all' | MediaKind;
type SortMode = 'title' | 'added';
type LoopMode = 'off' | 'track' | 'playlist';
type Playlist = {
  id: string;
  name: string;
  tracks: MediaFile[];
};

const PLAYLISTS_STORAGE_KEY = 'tempv2.playlists.v1';
const ONLINE_ARTWORK_CACHE_KEY = 'tempv2.online-artwork.v3';
const VISUALIZER_BAR_COUNT = 32;
const ARTWORK_PALETTES = [
  { background: '#24344A', accent: '#7AB8C8', shade: '#5762A5' },
  { background: '#48333B', accent: '#E59C78', shade: '#AA596B' },
  { background: '#263F3B', accent: '#9CCB97', shade: '#548A87' },
  { background: '#3D3551', accent: '#C4A5E8', shade: '#6F78BD' },
  { background: '#4B4030', accent: '#E1C17A', shade: '#B16F55' },
] as const;

function isMediaFile(value: unknown): value is MediaFile {
  if (!value || typeof value !== 'object') return false;
  const file = value as Record<string, unknown>;
  return (
    typeof file.uri === 'string' &&
    typeof file.name === 'string' &&
    (file.kind === 'audio' || file.kind === 'video') &&
    (file.size === undefined || typeof file.size === 'number') &&
    (file.addedAt === undefined || typeof file.addedAt === 'number') &&
    (file.artworkUri === undefined || typeof file.artworkUri === 'string') &&
    (file.title === undefined || typeof file.title === 'string') &&
    (file.artist === undefined || typeof file.artist === 'string') &&
    (file.album === undefined || typeof file.album === 'string')
  );
}

function getDisplayTitle(item: MediaFile) {
  return item.title || item.name.replace(/\.[^.]+$/, '');
}

function getRecordingKey(item: MediaFile) {
  const { title, artist } = getArtworkSearchTerms(item);
  const normalizedTitle = normalizeArtworkSearchText(title);
  const normalizedArtist = normalizeArtworkSearchText(artist);
  return normalizedTitle && normalizedArtist
    ? `recording:${normalizedArtist}:${normalizedTitle}`
    : null;
}

function isPlaylist(value: unknown): value is Playlist {
  if (!value || typeof value !== 'object') return false;
  const playlist = value as Record<string, unknown>;
  return (
    typeof playlist.id === 'string' &&
    typeof playlist.name === 'string' &&
    Array.isArray(playlist.tracks) &&
    playlist.tracks.every(isMediaFile)
  );
}

function formatTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = Math.floor(seconds % 60);
  return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`;
}

function getMediaKind(name: string): MediaKind | null {
  const extension = name.split('.').pop()?.toLowerCase();
  if (extension === 'mp3') return 'audio';
  if (extension === 'mp4') return 'video';
  return null;
}

function findNullByte(bytes: Uint8Array, start: number, utf16 = false) {
  for (let index = start; index < bytes.length; index += utf16 ? 2 : 1) {
    if (bytes[index] === 0 && (!utf16 || bytes[index + 1] === 0)) return index;
  }
  return bytes.length;
}

type Id3Metadata = Pick<MediaFile, 'artworkUri' | 'title' | 'artist' | 'album'>;

function decodeId3Text(frame: Uint8Array) {
  if (frame.length < 2) return '';
  const encoding = frame[0];
  const data = frame.subarray(1);
  const end = findNullByte(data, 0, encoding === 1 || encoding === 2);
  const text = data.subarray(0, end);
  const label = encoding === 0 ? 'iso-8859-1' : encoding === 1 ? 'utf-16' : encoding === 2 ? 'utf-16be' : 'utf-8';
  return new TextDecoder(label).decode(text).replace(/^\uFEFF/, '').trim();
}

async function extractId3Metadata(uri: string): Promise<Id3Metadata> {
  let handle: ReturnType<File['open']> | undefined;

  try {
    handle = new File(uri).open();
    const header = await handle.readBytes(10);
    if (
      header.length < 10 ||
      header[0] !== 0x49 ||
      header[1] !== 0x44 ||
      header[2] !== 0x33 ||
      header[3] < 2 ||
      header[3] > 4
    ) {
      return {};
    }

    const tagSize =
      ((header[6] & 0x7f) << 21) |
      ((header[7] & 0x7f) << 14) |
      ((header[8] & 0x7f) << 7) |
      (header[9] & 0x7f);
    if (tagSize <= 0 || tagSize > 8 * 1024 * 1024) return {};

    const tag = await handle.readBytes(tagSize);
    const metadata: Id3Metadata = {};
    let offset = 0;

    if (header[3] > 2 && (header[5] & 0x40)) {
      const extendedSize =
        header[3] === 4
          ? ((tag[0] & 0x7f) << 21) |
            ((tag[1] & 0x7f) << 14) |
            ((tag[2] & 0x7f) << 7) |
            (tag[3] & 0x7f)
          : (tag[0] << 24) | (tag[1] << 16) | (tag[2] << 8) | tag[3];
      offset = header[3] === 4 ? extendedSize : extendedSize + 4;
    }

    const frameHeaderSize = header[3] === 2 ? 6 : 10;
    const frameIdLength = header[3] === 2 ? 3 : 4;
    const titleFrameId = header[3] === 2 ? 'TT2' : 'TIT2';
    const artistFrameId = header[3] === 2 ? 'TP1' : 'TPE1';
    const albumFrameId = header[3] === 2 ? 'TAL' : 'TALB';
    const artworkFrameId = header[3] === 2 ? 'PIC' : 'APIC';

    while (offset + frameHeaderSize <= tag.length) {
      const frameId = String.fromCharCode(
        ...tag.subarray(offset, offset + frameIdLength),
      );
      const frameSize =
        header[3] === 2
          ? (tag[offset + 3] << 16) | (tag[offset + 4] << 8) | tag[offset + 5]
          : header[3] === 4
            ? ((tag[offset + 4] & 0x7f) << 21) |
              ((tag[offset + 5] & 0x7f) << 14) |
              ((tag[offset + 6] & 0x7f) << 7) |
              (tag[offset + 7] & 0x7f)
            :
              (tag[offset + 4] << 24) |
              (tag[offset + 5] << 16) |
              (tag[offset + 6] << 8) |
              tag[offset + 7];

      if (frameSize <= 0 || offset + frameHeaderSize + frameSize > tag.length) break;

      const payload = tag.subarray(offset + frameHeaderSize, offset + frameHeaderSize + frameSize);
      if (frameId === titleFrameId) metadata.title = decodeId3Text(payload);
      if (frameId === artistFrameId) metadata.artist = decodeId3Text(payload);
      if (frameId === albumFrameId) metadata.album = decodeId3Text(payload);

      if (frameId === artworkFrameId) {
        const textEncoding = payload[0];
        let cursor = 1;
        let mime = 'image/jpeg';
        if (header[3] === 2) {
          const format = String.fromCharCode(...payload.subarray(cursor, cursor + 3));
          mime = format === 'PNG' ? 'image/png' : 'image/jpeg';
          cursor += 3;
        } else {
          const mimeEnd = findNullByte(payload, cursor);
          const mimeBytes = payload.subarray(cursor, mimeEnd);
          const detectedMime = String.fromCharCode(...mimeBytes);
          if (/^image\/[a-z0-9.+-]+$/i.test(detectedMime)) mime = detectedMime;
          cursor = mimeEnd + 1;
        }
        if (cursor >= payload.length) break;
        cursor += 1;

        const utf16 = textEncoding === 1 || textEncoding === 2;
        const descriptionEnd = findNullByte(payload, cursor, utf16);
        cursor = descriptionEnd + (utf16 ? 2 : 1);
        const imageBytes = payload.subarray(cursor);
        if (imageBytes.length > 0 && imageBytes.length <= 2 * 1024 * 1024) {
          try {
            metadata.artworkUri = await storeArtworkBytes(imageBytes, mime, `embedded|${uri}`);
          } catch (error) {
            console.warn('Impossible de conserver la pochette intégrée.', error);
          }
        }
      }

      offset += frameHeaderSize + frameSize;
    }
    return metadata;
  } catch {
    return {};
  } finally {
    handle?.close();
  }
}

const onlineArtworkCache = new Map<string, string | null>();
let onlineArtworkCacheLoad: Promise<void> | null = null;
let musicBrainzRequestChain: Promise<void> = Promise.resolve();
let lastMusicBrainzRequestAt = 0;
const artworkDirectory = new Directory(Paths.document, 'artwork');

async function loadOnlineArtworkCache() {
  if (!onlineArtworkCacheLoad) {
    onlineArtworkCacheLoad = (async () => {
      try {
        const stored = await AsyncStorage.getItem(ONLINE_ARTWORK_CACHE_KEY);
        if (stored === null) return;
        const parsed: unknown = JSON.parse(stored);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === 'string' || value === null) onlineArtworkCache.set(key, value);
        }
      } catch (error) {
        console.warn('Pochettes en cache indisponibles.', error);
      }
    })();
  }
  await onlineArtworkCacheLoad;
}

async function saveOnlineArtworkCache() {
  try {
    await AsyncStorage.setItem(
      ONLINE_ARTWORK_CACHE_KEY,
      JSON.stringify(Object.fromEntries(onlineArtworkCache)),
    );
  } catch (error) {
    console.warn('Impossible de conserver le cache des pochettes.', error);
  }
}

function requestMusicBrainz(url: string) {
  const request = musicBrainzRequestChain.then(async () => {
    const delay = Math.max(0, 1100 - (Date.now() - lastMusicBrainzRequestAt));
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    lastMusicBrainzRequestAt = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': 'TempV2/1.2.0 (https://github.com/Ratatosk77/TempoV2)' },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`MusicBrainz a répondu ${response.status}.`);
      return response;
    } finally {
      clearTimeout(timeout);
    }
  });
  musicBrainzRequestChain = request.then(() => undefined, () => undefined);
  return request;
}

function getFilenameSearchTerms(name: string) {
  const title = name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim();
  const separator = title.match(/\s[-–—]\s/);
  if (!separator || separator.index === undefined) return { title, artist: '' };
  return {
    artist: title.slice(0, separator.index).trim(),
    title: title.slice(separator.index + separator[0].length).trim(),
  };
}

function getArtworkSearchTerms(item: MediaFile) {
  const filenameTerms = getFilenameSearchTerms(item.name);
  const titleTerms = item.title ? getFilenameSearchTerms(item.title) : { title: '', artist: '' };
  const rawTitle = titleTerms.title || item.title || filenameTerms.title;
  const bracketedArtist =
    rawTitle.match(/^\s*[【[]([^】\]]+)[】\]]/)?.[1] ??
    filenameTerms.title.match(/^\s*[【[]([^】\]]+)[】\]]/)?.[1] ??
    '';
  const filenameArtist = /^\d+$/.test(filenameTerms.artist) ? '' : filenameTerms.artist;
  const cleanTitle = (value: string) =>
    value
      .replace(/^\s*[【[][^】\]]+[】\]]\s*/, '')
      .replace(/\[[^\]]*\]|\([^)]*\)|（[^）]*）|［[^］]*］/g, ' ')
      .replace(/\b(?:official|audio|video|lyrics?|clip|visualizer|hd|4k)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  return {
    title: cleanTitle(rawTitle),
    artist: item.artist || titleTerms.artist || bracketedArtist || filenameArtist,
  };
}

function normalizeArtworkSearchText(value: string) {
  return normalizeFolderName(value)
    .replace(/\[[^\]]*\]|\([^)]*\)|（[^）]*）|［[^］]*］/g, ' ')
    .replace(/\b(?:official|audio|video|lyrics?|clip|visualizer|hd|4k)\b/gi, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function getTextSimilarity(first: string, second: string) {
  const normalizedFirst = normalizeArtworkSearchText(first);
  const normalizedSecond = normalizeArtworkSearchText(second);
  if (!normalizedFirst || !normalizedSecond) return 0;
  if (normalizedFirst === normalizedSecond) return 1;
  if (
    normalizedFirst.startsWith(`${normalizedSecond} `) ||
    normalizedSecond.startsWith(`${normalizedFirst} `)
  ) {
    return Math.min(normalizedFirst.length, normalizedSecond.length) /
      Math.max(normalizedFirst.length, normalizedSecond.length);
  }
  const firstWords = new Set(normalizedFirst.split(' '));
  const secondWords = new Set(normalizedSecond.split(' '));
  const sharedWords = [...firstWords].filter((word) => secondWords.has(word)).length;
  return sharedWords / new Set([...firstWords, ...secondWords]).size;
}

function isConfidentArtworkMatch(
  expectedTitle: string,
  expectedArtist: string,
  actualTitle: string,
  actualArtist: string,
) {
  const titleMatches = getTextSimilarity(expectedTitle, actualTitle) >= 0.9;
  const artistMatches =
    !expectedArtist ||
    normalizeArtworkSearchText(expectedArtist) === normalizeArtworkSearchText(actualArtist);
  return titleMatches && artistMatches;
}

function findArtworkMatch<T>(
  candidates: T[],
  title: string,
  artist: string,
  getTitle: (candidate: T) => string,
  getArtist: (candidate: T) => string,
) {
  const exactArtistMatch = candidates.find((candidate) =>
    isConfidentArtworkMatch(title, artist, getTitle(candidate), getArtist(candidate)),
  );
  if (exactArtistMatch) return exactArtistMatch;

  const normalizedTitle = normalizeArtworkSearchText(title);
  const exactTitleMatches = candidates.filter(
    (candidate) => normalizeArtworkSearchText(getTitle(candidate)) === normalizedTitle,
  );
  if (artist) return undefined;

  const matchingArtists = new Set(
    exactTitleMatches.map((candidate) => normalizeArtworkSearchText(getArtist(candidate))),
  );
  return exactTitleMatches.length > 0 && matchingArtists.size === 1 && !matchingArtists.has('')
    ? exactTitleMatches[0]
    : undefined;
}

function getYoutubeText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  if (typeof record.simpleText === 'string') return record.simpleText;
  if (Array.isArray(record.runs)) {
    return record.runs
      .map((run) =>
        run && typeof run === 'object' && typeof (run as Record<string, unknown>).text === 'string'
          ? (run as Record<string, string>).text
          : '',
      )
      .join('');
  }
  return '';
}

function getYoutubeThumbnail(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.thumbnails)) {
    const thumbnails = record.thumbnails
      .filter(
        (thumbnail): thumbnail is Record<string, unknown> =>
          Boolean(thumbnail) &&
          typeof thumbnail === 'object' &&
          typeof (thumbnail as Record<string, unknown>).url === 'string',
      )
      .sort(
        (first, second) =>
          Number(second.width ?? 0) * Number(second.height ?? 0) -
          Number(first.width ?? 0) * Number(first.height ?? 0),
      );
    if (typeof thumbnails[0]?.url === 'string') return thumbnails[0].url;
  }
  for (const child of Object.values(record)) {
    const thumbnail = getYoutubeThumbnail(child);
    if (thumbnail) return thumbnail;
  }
  return undefined;
}

function extractYoutubeInitialData(html: string): unknown {
  const markers = ['var ytInitialData =', 'ytInitialData =', '"ytInitialData":'];
  let markerIndex = -1;
  for (const marker of markers) {
    markerIndex = html.indexOf(marker);
    if (markerIndex >= 0) {
      markerIndex += marker.length;
      break;
    }
  }
  if (markerIndex < 0) throw new Error('Résultats YouTube introuvables.');

  const start = html.indexOf('{', markerIndex);
  if (start < 0) throw new Error('Réponse YouTube invalide.');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < html.length; index += 1) {
    const character = html[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === '{') depth += 1;
    else if (character === '}') {
      depth -= 1;
      if (depth === 0) return JSON.parse(html.slice(start, index + 1)) as unknown;
    }
  }
  throw new Error('Réponse YouTube incomplète.');
}

type YoutubeArtworkResult = {
  title: string;
  artist: string;
  artworkUri?: string;
};

function findYoutubeArtworkResults(value: unknown, results: YoutubeArtworkResult[] = []) {
  if (!value || typeof value !== 'object') return results;
  if (Array.isArray(value)) {
    for (const item of value) findYoutubeArtworkResults(item, results);
    return results;
  }

  const record = value as Record<string, unknown>;
  const video = record.videoRenderer;
  const musicTrack = record.musicResponsiveListItemRenderer;
  const renderer =
    (video && typeof video === 'object' ? video : undefined) ??
    (musicTrack && typeof musicTrack === 'object' ? musicTrack : undefined);

  if (renderer && typeof renderer === 'object') {
    const item = renderer as Record<string, unknown>;
    const columns = Array.isArray(item.flexColumns) ? item.flexColumns : [];
    const getColumnText = (index: number) => {
      const column = columns[index];
      if (!column || typeof column !== 'object') return '';
      const columnRecord = column as Record<string, unknown>;
      const flexColumn = columnRecord.musicResponsiveListItemFlexColumnRenderer;
      return flexColumn && typeof flexColumn === 'object'
        ? getYoutubeText((flexColumn as Record<string, unknown>).text)
        : '';
    };
    const title = getYoutubeText(item.title) || getColumnText(0);
    const artist =
      getYoutubeText(item.ownerText) ||
      getYoutubeText(item.shortBylineText) ||
      getYoutubeText(item.longBylineText) ||
      getColumnText(1).split(/\s[•·]\s/)[0].trim();
    const artworkUri = getYoutubeThumbnail(item.thumbnail);
    if (title && artworkUri) results.push({ title, artist, artworkUri });
  }

  for (const child of Object.values(record)) findYoutubeArtworkResults(child, results);
  return results;
}

function findYoutubeArtworkMatch(
  results: YoutubeArtworkResult[],
  title: string,
  artist: string,
) {
  const expectedTitle = normalizeArtworkSearchText(title);
  const titleMatches = (candidateTitle: string) => {
    const normalizedTitle = normalizeArtworkSearchText(candidateTitle);
    return (
      getTextSimilarity(title, candidateTitle) >= 0.9 ||
      (Array.from(expectedTitle).filter((character) => /[\p{L}\p{N}]/u.test(character)).length >= 2 &&
        ` ${normalizedTitle} `.includes(` ${expectedTitle} `))
    );
  };

  if (!artist) {
    const matchingTitles = results.filter((result) => titleMatches(result.title));
    const matchingArtists = new Set(
      matchingTitles.map((result) => normalizeArtworkSearchText(result.artist)),
    );
    return matchingTitles.length > 0 &&
      matchingArtists.size === 1 &&
      !matchingArtists.has('')
      ? matchingTitles[0]
      : undefined;
  }

  const expectedArtist = normalizeArtworkSearchText(artist);
  return results.find((result) => {
    const candidateTitle = normalizeArtworkSearchText(result.title);
    const candidateArtist = normalizeArtworkSearchText(
      result.artist.replace(/\s*-\s*(?:topic|vevo)\s*$/i, ''),
    );
    const hasExpectedArtistInTitle =
      ` ${candidateTitle} `.includes(` ${expectedArtist} `);
    const artistMatches =
      candidateArtist === expectedArtist ||
      ` ${candidateArtist} `.includes(` ${expectedArtist} `) ||
      hasExpectedArtistInTitle;
    return titleMatches(result.title) && artistMatches;
  });
}

function findYoutubeHtmlArtwork(
  html: string,
  title: string,
  artist: string,
): string | undefined {
  const expectedTitle = normalizeArtworkSearchText(title);
  const expectedArtist = normalizeArtworkSearchText(artist);
  const ids = [...new Set([
    ...[...html.matchAll(/["']\/watch\?v=([a-zA-Z0-9_-]{11})["']/g)].map((match) => match[1]),
    ...[...html.matchAll(/["']videoId["']\s*:\s*["']([a-zA-Z0-9_-]{11})["']/g)].map((match) => match[1]),
  ])];

  for (const id of ids) {
    const idIndex = html.indexOf(id);
    if (idIndex < 0) continue;
    const surrounding = html.slice(
      Math.max(0, idIndex - 6000),
      Math.min(html.length, idIndex + 6000),
    );
    const normalizedSurrounding = normalizeArtworkSearchText(
      surrounding
        .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        )
        .replace(/\\[nrt]/g, ' ')
        .replace(/\\(["'\\/])/g, '$1'),
    );
    if (!normalizedSurrounding.includes(expectedTitle)) continue;
    if (expectedArtist &&
      !normalizedSurrounding.includes(expectedArtist)) continue;
    return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
  }
  return undefined;
}

async function findYoutubeArtwork(
  title: string,
  artist: string,
  cacheKey: string,
) {
  try {
    const queries = [...new Set([
      [artist, `"${title}"`].filter(Boolean).join(' '),
      [artist, title].filter(Boolean).join(' '),
      `"${title}"`,
    ])];
    const endpoints = [
      (query: string) => `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
      (query: string) => `https://music.youtube.com/search?q=${encodeURIComponent(query)}`,
    ];

    for (const endpoint of endpoints) {
      for (const query of queries) {
        try {
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), 8000);
          let html: string;
          try {
            const response = await fetch(endpoint(query), {
              headers: { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0 (Linux; Android 10)' },
              signal: controller.signal,
            });
            if (!response.ok) throw new Error(`YouTube a répondu ${response.status}.`);
            html = await response.text();
          } finally {
            clearTimeout(timeout);
          }

          const htmlMatch = findYoutubeHtmlArtwork(html, title, artist);
          if (htmlMatch) return await saveDownloadedArtwork(htmlMatch, cacheKey);
          const results = findYoutubeArtworkResults(extractYoutubeInitialData(html));
          const match = findYoutubeArtworkMatch(results, title, artist);
          if (match?.artworkUri) return await saveDownloadedArtwork(match.artworkUri, cacheKey);
        } catch (error) {
          console.warn('Une recherche YouTube n’a pas abouti.', error);
        }
      }
    }
  } catch (error) {
    console.warn('Recherche YouTube impossible.', error);
  }
  return undefined;
}

async function fetchArtworkJson(url: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Le service de pochettes a répondu ${response.status}.`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function saveDownloadedArtwork(uri: string, cacheKey: string) {
  if (!uri.startsWith('https://')) return undefined;
  artworkDirectory.create({ intermediates: true, idempotent: true });
  const extension = new URL(uri).pathname.match(/\.(png|webp|jpe?g)$/i)?.[1] ?? 'jpg';
  const localCover = new File(artworkDirectory, getArtworkCacheFilename(cacheKey, extension));
  if (!localCover.exists) {
    await File.downloadFileAsync(uri, localCover, { idempotent: true });
  }
  if (!localCover.exists) throw new Error('La pochette n’a pas pu être enregistrée localement.');
  onlineArtworkCache.set(cacheKey, localCover.uri);
  await saveOnlineArtworkCache();
  return localCover.uri;
}

function getArtworkCacheFilename(key: string, extension: string) {
  let hash = 2166136261;
  for (let index = 0; index < key.length; index += 1) {
    hash = Math.imul(hash ^ key.charCodeAt(index), 16777619);
  }
  return `cover-${(hash >>> 0).toString(16)}.${extension}`;
}

async function storeArtworkBytes(bytes: Uint8Array, mime: string, key: string) {
  artworkDirectory.create({ intermediates: true, idempotent: true });
  const extension = mime.split('/')[1]?.replace('jpeg', 'jpg') || 'jpg';
  const file = new File(artworkDirectory, getArtworkCacheFilename(key, extension));
  if (!file.exists || file.size !== bytes.length) {
    file.create({ intermediates: true, overwrite: true });
    await file.write(bytes);
  }
  if (!file.exists) throw new Error('La pochette n’a pas été écrite sur le stockage local.');
  return file.uri;
}

async function findOnlineArtwork(item: MediaFile, refresh = false) {
  const { title, artist } = getArtworkSearchTerms(item);
  if (!title) return undefined;

  const cacheKey = [artist, title]
    .map((part) => part.trim().toLocaleLowerCase())
    .join('|');
  await loadOnlineArtworkCache();
  if (!refresh) {
    const cachedUri = onlineArtworkCache.get(cacheKey);
    if (cachedUri) {
      try {
        if (new File(cachedUri).exists) return cachedUri;
      } catch (error) {
        console.warn('Pochette locale illisible.', error);
      }
      onlineArtworkCache.delete(cacheKey);
    }
  }

  const escapeQuery = (value: string) => value.replace(/["\\]/g, '\\$&');
  const releaseIds: string[] = [];

  try {
    const recordingQuery = [
      `recording:"${escapeQuery(title)}"`,
      artist ? `artist:"${escapeQuery(artist)}"` : '',
    ].filter(Boolean).join(' AND ');
    const recordingResponse = await requestMusicBrainz(
      `https://musicbrainz.org/ws/2/recording/?query=${encodeURIComponent(recordingQuery)}&fmt=json&limit=8`,
    );
    const recordingData = (await recordingResponse.json()) as {
      recordings?: {
        id: string;
        title?: string;
        score?: number;
        'artist-credit'?: { name?: string; artist?: { name?: string } }[];
        releases?: { id: string }[];
      }[];
    };
    const matchingRecordings = (recordingData.recordings ?? [])
      .filter((recording) => (recording.score ?? 0) >= 70)
      .filter((recording) =>
        isConfidentArtworkMatch(
          title,
          artist,
          recording.title ?? '',
          (recording['artist-credit'] ?? [])
            .map((credit) => credit.artist?.name ?? credit.name ?? '')
            .join(' '),
        ),
      );
    releaseIds.push(
      ...matchingRecordings.flatMap((recording) =>
        (recording.releases ?? []).map((release) => release.id),
      ),
    );

    if (matchingRecordings.length > 0 && releaseIds.length === 0) {
      const detailResponse = await requestMusicBrainz(
        `https://musicbrainz.org/ws/2/recording/${matchingRecordings[0].id}?inc=releases&fmt=json`,
      );
      const detailData = (await detailResponse.json()) as {
        releases?: { id: string }[];
      };
      releaseIds.push(...(detailData.releases ?? []).map((release) => release.id));
    }

    for (const releaseId of [...new Set(releaseIds)].slice(0, 3)) {
      try {
        const coverData = (await fetchArtworkJson(
          `https://coverartarchive.org/release/${releaseId}`,
        )) as {
          images?: {
            front?: boolean;
            image?: string;
            thumbnails?: Record<string, string>;
          }[];
        };
        const cover = coverData.images?.find((image) => image.front) ?? coverData.images?.[0];
        const coverUri = cover?.thumbnails?.['500'] ?? cover?.thumbnails?.large ?? cover?.image;
        if (coverUri) {
          const savedUri = await saveDownloadedArtwork(coverUri, cacheKey);
          if (savedUri) return savedUri;
        }
      } catch (error) {
        console.warn('Pochette MusicBrainz indisponible.', error);
      }
    }
  } catch (error) {
    console.warn('Recherche MusicBrainz impossible; essai des catalogues musicaux.', error);
  }

  const searchTerm = [artist, title].filter(Boolean).join(' ');
  try {
    const deezerData = (await fetchArtworkJson(
      `https://api.deezer.com/search?q=${encodeURIComponent(searchTerm)}&limit=8`,
    )) as {
      data?: {
        title?: string;
        artist?: { name?: string };
        album?: { cover_big?: string; cover_medium?: string; cover?: string };
      }[];
    };
    let deezerMatch = findArtworkMatch(
      deezerData.data ?? [],
      title,
      artist,
      (result) => result.title ?? '',
      (result) => result.artist?.name ?? '',
    );
    if (!deezerMatch && artist) {
      const titleOnlyData = (await fetchArtworkJson(
        `https://api.deezer.com/search?q=${encodeURIComponent(title)}&limit=8`,
      )) as typeof deezerData;
      deezerMatch = findArtworkMatch(
        titleOnlyData.data ?? [],
        title,
        artist,
        (result) => result.title ?? '',
        (result) => result.artist?.name ?? '',
      );
    }
    const deezerCover =
      deezerMatch?.album?.cover_big ??
      deezerMatch?.album?.cover_medium ??
      deezerMatch?.album?.cover;
    if (deezerCover) {
      const savedUri = await saveDownloadedArtwork(deezerCover, cacheKey);
      if (savedUri) return savedUri;
    }
  } catch (error) {
    console.warn('Recherche Deezer impossible; essai Apple Music.', error);
  }

  try {
    const appleData = (await fetchArtworkJson(
      `https://itunes.apple.com/search?entity=song&limit=10&term=${encodeURIComponent(searchTerm)}`,
    )) as {
      results?: {
        trackName?: string;
        artistName?: string;
        artworkUrl100?: string;
        artworkUrl60?: string;
      }[];
    };
    let appleMatch = findArtworkMatch(
      appleData.results ?? [],
      title,
      artist,
      (result) => result.trackName ?? '',
      (result) => result.artistName ?? '',
    );
    if (!appleMatch && artist) {
      const titleOnlyData = (await fetchArtworkJson(
        `https://itunes.apple.com/search?entity=song&limit=10&term=${encodeURIComponent(title)}`,
      )) as typeof appleData;
      appleMatch = findArtworkMatch(
        titleOnlyData.results ?? [],
        title,
        artist,
        (result) => result.trackName ?? '',
        (result) => result.artistName ?? '',
      );
    }
    if (appleMatch?.artworkUrl100 || appleMatch?.artworkUrl60) {
      const artworkUri = appleMatch.artworkUrl100 ?? appleMatch.artworkUrl60 ?? '';
      const highResolutionUri = artworkUri.replace(/\/\d+x\d+bb(?=\.)/, '/600x600bb');
      const savedUri = await saveDownloadedArtwork(highResolutionUri, cacheKey);
      if (savedUri) return savedUri;
    }
  } catch (error) {
    console.warn('Recherche Apple Music impossible.', error);
  }

  return await findYoutubeArtwork(title, artist, cacheKey);
}

function getArtworkPalette(name: string) {
  let hash = 0;
  for (let index = 0; index < name.length; index += 1) {
    hash = (hash * 31 + name.charCodeAt(index)) >>> 0;
  }
  return ARTWORK_PALETTES[hash % ARTWORK_PALETTES.length];
}

function getArtworkMonogram(name: string) {
  const title = name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  const initials = title
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word.charAt(0))
    .join('')
    .toUpperCase();
  return initials || 'MP';
}

function TrackArtwork({
  item,
  large = false,
  artworkUri,
}: {
  item: MediaFile;
  large?: boolean;
  artworkUri?: string;
}) {
  const imageUri = artworkUri ?? item.artworkUri;
  if (imageUri) {
    return (
      <Image
        accessibilityIgnoresInvertColors
        accessibilityLabel={`Pochette de ${item.name}`}
        resizeMode="cover"
        source={{ uri: imageUri }}
        style={[styles.trackArtworkImage, large && styles.largeArtworkImage]}
      />
    );
  }

  const palette = getArtworkPalette(item.name);
  return (
    <View
      accessible={false}
      style={[
        styles.trackArtwork,
        large && styles.largeArtwork,
        { backgroundColor: palette.background },
      ]}
    >
      <View pointerEvents="none" style={[styles.artworkOrb, { backgroundColor: palette.accent }]} />
      <View pointerEvents="none" style={[styles.artworkStripe, { backgroundColor: palette.shade }]} />
      <Text style={[styles.artworkInitials, large && styles.largeArtworkInitials]}>
        {getArtworkMonogram(item.name)}
      </Text>
      <Text style={[styles.artworkType, large && styles.largeArtworkType]}>
        {item.kind === 'audio' ? 'MP3' : 'MP4'}
      </Text>
    </View>
  );
}

function normalizeFolderName(name: string) {
  return name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function getNextPlaylistTrack(
  playlist: Playlist,
  currentUri: string,
  loopMode: LoopMode,
): MediaFile | null {
  const currentIndex = playlist.tracks.findIndex((item) => item.uri === currentUri);
  if (currentIndex < 0) return null;
  return playlist.tracks[currentIndex + 1] ??
    (loopMode === 'playlist' ? playlist.tracks[0] ?? null : null);
}

export default function App() {
  const [mediaFiles, setMediaFiles] = useState<MediaFile[]>([]);
  const [selectedUri, setSelectedUri] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [sortMode, setSortMode] = useState<SortMode>('added');
  const [progressWidth, setProgressWidth] = useState(0);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const playlistsRef = useRef(playlists);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string | null>(null);
  const [playingPlaylistId, setPlayingPlaylistId] = useState<string | null>(null);
  const [showPlaylists, setShowPlaylists] = useState(false);
  const [isEditingPlaylist, setIsEditingPlaylist] = useState(false);
  const [draftPlaylistId, setDraftPlaylistId] = useState<string | null>(null);
  const [playlistName, setPlaylistName] = useState('');
  const [draftTrackUris, setDraftTrackUris] = useState<string[]>([]);
  const [isScanning, setIsScanning] = useState(false);
  const [isSearchingArtwork, setIsSearchingArtwork] = useState(false);
  const [artworkSearchProgress, setArtworkSearchProgress] = useState(0);
  const [artworkSearchTotal, setArtworkSearchTotal] = useState(0);
  const [loopMode, setLoopMode] = useState<LoopMode>('off');
  const [visualizerEnabled, setVisualizerEnabled] = useState(false);
  const [visualizerLevels, setVisualizerLevels] = useState<number[]>(
    () => Array(VISUALIZER_BAR_COUNT).fill(0.06),
  );
  const [audioQueue, setAudioQueue] = useState<{
    tracks: MediaFile[];
    selectedUri: string | null;
  }>({ tracks: [], selectedUri: null });
  const audioPlaylist = useAudioPlaylist({
    sources: audioQueue.tracks.map((track) => track.uri),
  });
  const audioPlaylistRef = useRef(audioPlaylist);
  const audioStatus = useAudioPlaylistStatus(audioPlaylist);
  const player = useAudioPlayer(null);
  const playerRef = useRef(player);
  const playerStatus = useAudioPlayerStatus(player);
  const videoPlayer = useVideoPlayer(null);
  const playbackQueue = useRef({
    loopMode,
    mediaFiles,
    playingPlaylistId,
    playlists,
    selectedUri,
    tracks: [] as MediaFile[],
  });
  const lastVisualizerUpdateAt = useRef(0);
  const selectedMedia =
    mediaFiles.find((item) => item.uri === selectedUri) ??
    playlists.flatMap((playlist) => playlist.tracks).find((item) => item.uri === selectedUri) ??
    null;
  const selectedPlaylist = playlists.find((item) => item.id === selectedPlaylistId) ?? null;
  const visibleMedia = useMemo(() => {
    const filtered = mediaFiles.filter((item) => filter === 'all' || item.kind === filter);
    return filtered.sort((first, second) => {
      if (sortMode === 'title') {
        return getDisplayTitle(first).localeCompare(getDisplayTitle(second), 'fr', {
          numeric: true,
          sensitivity: 'base',
        });
      }
      return (second.addedAt ?? 0) - (first.addedAt ?? 0);
    });
  }, [filter, mediaFiles, sortMode]);
  const missingArtworkCount = mediaFiles.filter(
    (item) => item.kind === 'audio' && !item.artworkUri,
  ).length;
  const audioFileCount = mediaFiles.filter((item) => item.kind === 'audio').length;
  const progress = audioStatus.duration
    ? Math.min(audioStatus.currentTime / audioStatus.duration, 1)
    : 0;
  const savePlaylists = useCallback(async (updatedPlaylists: Playlist[]) => {
    try {
      const playlistsForStorage = updatedPlaylists.map(({ tracks, ...playlist }) => ({
        ...playlist,
        tracks: tracks.map(({ artworkUri, ...track }) =>
          artworkUri && !artworkUri.startsWith('data:')
            ? { ...track, artworkUri }
            : track,
        ),
      }));
      await AsyncStorage.setItem(PLAYLISTS_STORAGE_KEY, JSON.stringify(playlistsForStorage));
      playlistsRef.current = updatedPlaylists;
      setPlaylists(updatedPlaylists);
      return true;
    } catch (error) {
      Alert.alert(
        'Enregistrement impossible',
        error instanceof Error ? error.message : 'Une erreur inattendue est survenue.',
      );
      return false;
    }
  }, []);

  const applyArtworkToRelatedTracks = useCallback(async (
    item: MediaFile,
    artworkUri: string,
    replaceExisting = false,
  ) => {
    const recordingKey = getRecordingKey(item);
    const matches = (track: MediaFile) =>
      track.uri === item.uri ||
      (recordingKey !== null && getRecordingKey(track) === recordingKey);
    const updateTrack = (track: MediaFile) =>
      matches(track) && (replaceExisting || !track.artworkUri)
        ? { ...track, artworkUri }
        : track;

    setMediaFiles((current) =>
      current.map(updateTrack),
    );
    playbackQueue.current = {
      ...playbackQueue.current,
      tracks: playbackQueue.current.tracks.map(updateTrack),
    };

    const updatedPlaylists = playlistsRef.current.map((playlist) => ({
      ...playlist,
      tracks: playlist.tracks.map(updateTrack),
    }));
    if (updatedPlaylists.some((playlist, index) =>
      playlist.tracks.some((track, trackIndex) =>
        track.artworkUri !== playlistsRef.current[index]?.tracks[trackIndex]?.artworkUri,
      ),
    )) {
      await savePlaylists(updatedPlaylists);
    }

    const selectedTrack = playbackQueue.current.tracks.find(
      (track) => track.uri === playbackQueue.current.selectedUri,
    );
    if (selectedTrack?.artworkUri) {
      audioPlaylistRef.current.updateLockScreenMetadata({
        title: getDisplayTitle(selectedTrack),
        artist:
          selectedTrack.artist ||
          getFilenameSearchTerms(selectedTrack.name).artist ||
          'Fichier local',
        artworkUrl: selectedTrack.artworkUri,
      });
    }
  }, [savePlaylists]);

  const lookupMissingArtwork = useCallback(async (
    items: MediaFile[],
    replaceExisting = false,
  ) => {
    const missingArtwork = items.filter(
      (item) => item.kind === 'audio' && (replaceExisting || !item.artworkUri),
    );
    let found = 0;
    setArtworkSearchProgress(0);
    setArtworkSearchTotal(missingArtwork.length);

    for (const [index, item] of missingArtwork.entries()) {
      const artworkUri = await findOnlineArtwork(item, replaceExisting);
      if (artworkUri) {
        found += 1;
        await applyArtworkToRelatedTracks(item, artworkUri, replaceExisting);
      }
      setArtworkSearchProgress(index + 1);
    }

    return { found, total: missingArtwork.length };
  }, [applyArtworkToRelatedTracks]);

  const searchMissingArtwork = async (items: MediaFile[] = mediaFiles) => {
    const missingArtwork = items.filter((item) => item.kind === 'audio' && !item.artworkUri);
    if (missingArtwork.length === 0) {
      Alert.alert('Pochettes à jour', 'Tous vos morceaux ont déjà une pochette intégrée ou enregistrée.');
      return;
    }

    setIsSearchingArtwork(true);
    try {
      const result = await lookupMissingArtwork(missingArtwork);
      Alert.alert(
        'Recherche terminée',
        result.found > 0
          ? `${result.found} pochette${result.found === 1 ? '' : 's'} trouvée${result.found === 1 ? '' : 's'} et enregistrée${result.found === 1 ? '' : 's'} pour une consultation hors ligne.`
          : 'Aucune pochette correspondante trouvée. Vous pourrez réessayer plus tard.',
      );
    } finally {
      setIsSearchingArtwork(false);
    }
  };

  const repairExistingArtwork = () => {
    const audioFiles = mediaFiles.filter((item) => item.kind === 'audio');
    if (audioFiles.length === 0) return;

    Alert.alert(
      'Vérifier les pochettes existantes ?',
      `Tempo va rechercher chaque morceau dans les catalogues en ligne. Une pochette ne sera remplacée qu’avec un titre correspondant précisément${audioFiles.some((item) => getArtworkSearchTerms(item).artist) ? ' et le même artiste' : ''}. Si aucune correspondance fiable n’est trouvée, la pochette actuelle est conservée. Les noms et métadonnées des morceaux seront recherchés en ligne.`,
      [
        { text: 'Annuler', style: 'cancel' },
        {
          text: 'Vérifier',
          onPress: async () => {
            setIsSearchingArtwork(true);
            try {
              const result = await lookupMissingArtwork(audioFiles, true);
              Alert.alert(
                'Vérification terminée',
                result.found > 0
                  ? `${result.found} pochette${result.found === 1 ? '' : 's'} vérifiée${result.found === 1 ? '' : 's'} et mise à jour.`
                  : 'Aucune correspondance assez fiable. Vos pochettes actuelles ont été conservées.',
              );
            } catch (error) {
              Alert.alert(
                'Recherche impossible',
                error instanceof Error ? error.message : 'Une erreur inattendue est survenue.',
              );
            } finally {
              setIsSearchingArtwork(false);
            }
          },
        },
      ],
    );
  };

  const offerArtworkSearch = (items: MediaFile[]) => {
    const missingArtwork = items.filter((item) => item.kind === 'audio' && !item.artworkUri);
    if (missingArtwork.length === 0) return;

    Alert.alert(
      'Rechercher les pochettes ?',
      `${missingArtwork.length} morceau${missingArtwork.length === 1 ? '' : 'x'} sans pochette. Autorisez une recherche en ligne ? Les pochettes trouvées seront gardées hors ligne.`,
      [
        { text: 'Pas maintenant', style: 'cancel' },
        {
          text: 'Rechercher',
          onPress: () => void searchMissingArtwork(items),
        },
      ],
    );
  };

  const playMedia = useCallback(
    (item: MediaFile, playlistId: string | null = null) => {
      const playlist = playlists.find((candidate) => candidate.id === playlistId);
      const queue = playlist
        ? playlist.tracks.filter((track) => track.kind === 'audio')
        : mediaFiles
            .filter((track) => track.kind === 'audio')
            .slice()
            .sort((first, second) =>
              sortMode === 'title'
                ? getDisplayTitle(first).localeCompare(getDisplayTitle(second), 'fr', {
                    numeric: true,
                    sensitivity: 'base',
                  })
                : (second.addedAt ?? 0) - (first.addedAt ?? 0),
            );
      if (item.kind === 'audio' && !queue.some((track) => track.uri === item.uri)) {
        queue.push(item);
      }
      playbackQueue.current = {
        ...playbackQueue.current,
        playingPlaylistId: playlistId,
        selectedUri: item.uri,
        tracks: queue,
      };
      setSelectedUri(item.uri);
      setPlayingPlaylistId(playlistId);
      if (item.kind === 'audio') {
        videoPlayer.pause();
        setAudioQueue({ tracks: queue, selectedUri: item.uri });
      } else {
        audioPlaylistRef.current.pause();
        audioPlaylistRef.current.clearLockScreenControls();
        player.pause();
        videoPlayer.pause();
        videoPlayer.replace(item.uri);
        videoPlayer.play();
      }
    },
    [mediaFiles, player, playlists, sortMode, videoPlayer],
  );

  const playAdjacentTrack = (direction: -1 | 1) => {
    if (audioPlaylistRef.current.trackCount < 2) return;
    if (direction < 0) audioPlaylistRef.current.previous();
    else audioPlaylistRef.current.next();
  };

  useEffect(() => {
    let active = true;
    void setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: 'doNotMix',
      allowsRecording: false,
    }).catch((error: unknown) => {
      if (active) {
        Alert.alert(
          'Audio indisponible',
          error instanceof Error ? error.message : 'Le mode audio n’a pas pu être activé.',
        );
      }
    });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const subscription = audioPlaylist.addListener('playlistStatusUpdate', (status) => {
      if ('error' in status && typeof status.error === 'string') {
        Alert.alert('Lecture impossible', status.error);
      }
    });
    return () => subscription.remove();
  }, [audioPlaylist]);

  useEffect(() => {
    audioPlaylistRef.current = audioPlaylist;
    playerRef.current = player;
    audioPlaylistRef.current.muted = true;
    playerRef.current.volume = 1;
  }, [audioPlaylist, player]);

  useEffect(() => {
    audioPlaylistRef.current.loop =
      loopMode === 'track' ? 'single' : loopMode === 'playlist' ? 'all' : 'none';
    playerRef.current.loop = loopMode === 'track';
  }, [audioPlaylist, loopMode]);

  useEffect(() => {
    const item = audioQueue.tracks.find((track) => track.uri === audioQueue.selectedUri);
    if (!item) return;

    const trackIndex = audioQueue.tracks.findIndex((track) => track.uri === item.uri);
    audioPlaylist.skipTo(trackIndex);
    audioPlaylist.setActiveForLockScreen(
      true,
      {
        title: getDisplayTitle(item),
        artist: item.artist || getFilenameSearchTerms(item.name).artist || 'Fichier local',
        artworkUrl: item.artworkUri,
      },
      {
        showSeekBackward: true,
        showSeekForward: true,
        showNextTrack: true,
        showPreviousTrack: true,
        seekBackwardIntervalSeconds: 15,
        seekForwardIntervalSeconds: 15,
      },
    );
    audioPlaylist.play();
  }, [audioPlaylist, audioQueue.selectedUri, audioQueue.tracks]);

  useEffect(() => {
    const subscription = audioPlaylist.addListener('trackChanged', ({ currentIndex }) => {
      const item = playbackQueue.current.tracks[currentIndex];
      if (!item) return;

      playbackQueue.current = { ...playbackQueue.current, selectedUri: item.uri };
      setSelectedUri(item.uri);
      audioPlaylist.updateLockScreenMetadata({
        title: getDisplayTitle(item),
        artist: item.artist || getFilenameSearchTerms(item.name).artist || 'Fichier local',
        artworkUrl: item.artworkUri,
      });
    });
    return () => subscription.remove();
  }, [audioPlaylist]);

  useEffect(() => {
    if (selectedMedia?.kind !== 'audio') {
      player.pause();
      return;
    }

    player.replace(selectedMedia.uri);
  }, [player, selectedMedia?.kind, selectedMedia?.uri]);

  useEffect(() => {
    if (selectedMedia?.kind !== 'audio') return;
    if (audioStatus.playing) player.play();
    else player.pause();
  }, [audioStatus.playing, player, selectedMedia?.kind]);

  useEffect(() => {
    if (
      selectedMedia?.kind !== 'audio' ||
      !audioStatus.isLoaded ||
      !playerStatus.isLoaded ||
      Math.abs(audioStatus.currentTime - playerStatus.currentTime) < 2
    ) {
      return;
    }
    void player.seekTo(audioStatus.currentTime);
    if (audioStatus.playing) player.play();
  }, [
    audioStatus.currentTime,
    audioStatus.isLoaded,
    audioStatus.playing,
    player,
    playerStatus.currentTime,
    playerStatus.isLoaded,
    selectedMedia?.kind,
  ]);

  useEffect(() => {
    if (!visualizerEnabled || selectedMedia?.kind !== 'audio') {
      player.setAudioSamplingEnabled(false);
      return;
    }

    player.setAudioSamplingEnabled(true);
    const subscription = player.addListener('audioSampleUpdate', (sample) => {
      const now = Date.now();
      if (now - lastVisualizerUpdateAt.current < 80) return;
      lastVisualizerUpdateAt.current = now;
      const channels = sample.channels.map((channel) => channel.frames);
      if (channels.length === 0) return;
      const frameCount = Math.min(...channels.map((frames) => frames.length));
      if (frameCount === 0) return;

      const levels = Array.from({ length: VISUALIZER_BAR_COUNT }, (_, index) => {
        const start = Math.floor((index * frameCount) / VISUALIZER_BAR_COUNT);
        const end = Math.max(start + 1, Math.floor(((index + 1) * frameCount) / VISUALIZER_BAR_COUNT));
        let energy = 0;
        let count = 0;
        for (const frames of channels) {
          for (let frame = start; frame < end; frame += 1) {
            const value = frames[frame] ?? 0;
            energy += value * value;
            count += 1;
          }
        }
        return Math.max(0.06, Math.min(1, Math.sqrt(energy / Math.max(count, 1)) * 6));
      });
      setVisualizerLevels(levels);
    });

    return () => {
      subscription.remove();
      player.setAudioSamplingEnabled(false);
    };
  }, [player, selectedMedia?.kind, visualizerEnabled]);

  const scanDownloads = useCallback(async () => {
    if (Platform.OS !== 'android') {
      Alert.alert(
        'Scan indisponible',
        'Le scan automatique du dossier Téléchargements est disponible sur Android. Vous pouvez importer vos fichiers manuellement.',
      );
      return;
    }

    setIsScanning(true);
    try {
      const permission = await MediaLibrary.requestPermissionsAsync(false, ['audio', 'video']);
      if (!permission.granted) {
        Alert.alert(
          'Accès aux médias refusé',
          'Autorisez l’accès aux fichiers audio et vidéo pour détecter les MP3 et MP4 téléchargés.',
        );
        return;
      }

      const albums = await MediaLibrary.Album.getAll();
      const downloadAlbums: MediaLibrary.Album[] = [];
      for (const album of albums) {
        const title = normalizeFolderName(await album.getTitle());
        if (title.includes('download') || title.includes('telecharg')) {
          downloadAlbums.push(album);
        }
      }

      if (downloadAlbums.length === 0) {
        Alert.alert(
          'Dossier introuvable',
          'Aucun dossier Téléchargements n’a été trouvé dans la médiathèque de l’appareil.',
        );
        return;
      }

      const downloadedAssets = (await Promise.all(
        downloadAlbums.map((album) => album.getAssets()),
      )).flat();
      const addedAt = Date.now();
      const downloadedFiles = await Promise.all(
        downloadedAssets.map(async (asset): Promise<MediaFile | null> => {
          const name = await asset.getFilename();
          const kind = getMediaKind(name);
          if (!kind) return null;
          const uri = await asset.getUri();
          const metadata = kind === 'audio' ? await extractId3Metadata(uri) : {};
          return {
            uri,
            name,
            kind,
            addedAt,
            ...metadata,
          };
        }),
      );
      const supportedFiles = downloadedFiles.filter((item): item is MediaFile => item !== null);

      setMediaFiles((current) => {
        const knownUris = new Set(current.map((item) => item.uri));
        return [
          ...current,
          ...supportedFiles.filter((item) => !knownUris.has(item.uri)),
        ];
      });
      if (supportedFiles.length === 0) {
        Alert.alert('Aucun média trouvé', 'Le dossier Téléchargements ne contient aucun MP3 ou MP4.');
      }
    } catch (error) {
      Alert.alert(
        'Scan impossible',
        error instanceof Error ? error.message : 'Une erreur inattendue est survenue.',
      );
    } finally {
      setIsScanning(false);
    }
  }, []);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const timer = setTimeout(() => void scanDownloads(), 0);
    return () => clearTimeout(timer);
  }, [scanDownloads]);

  useEffect(() => {
    let active = true;
    const loadPlaylists = async () => {
      try {
        const stored = await AsyncStorage.getItem(PLAYLISTS_STORAGE_KEY);
        if (stored === null) return;
        const parsed: unknown = JSON.parse(stored);
        if (!Array.isArray(parsed) || !parsed.every(isPlaylist)) {
          throw new Error('Les playlists enregistrées sont dans un format invalide.');
        }
        if (active) {
          playlistsRef.current = parsed;
          setPlaylists(parsed);
        }
      } catch (error) {
        Alert.alert(
          'Chargement des playlists impossible',
          error instanceof Error ? error.message : 'Une erreur inattendue est survenue.',
        );
      }
    };
    void loadPlaylists();
    return () => {
      active = false;
    };
  }, []);

  const startPlaylistCreation = () => {
    setDraftPlaylistId(null);
    setPlaylistName('');
    setDraftTrackUris([]);
    setIsEditingPlaylist(true);
  };

  const startAddingToPlaylist = (playlist: Playlist) => {
    setDraftPlaylistId(playlist.id);
    setPlaylistName(playlist.name);
    setDraftTrackUris(playlist.tracks.map((track) => track.uri));
    setIsEditingPlaylist(true);
  };

  const savePlaylistDraft = async () => {
    const name = playlistName.trim();
    if (!name) {
      Alert.alert('Nom requis', 'Donnez un nom à votre playlist.');
      return;
    }

    const previousTracks = playlists.find((item) => item.id === draftPlaylistId)?.tracks ?? [];
    const tracks = draftTrackUris
      .map((uri) =>
        mediaFiles.find((item) => item.uri === uri) ??
        previousTracks.find((item) => item.uri === uri),
      )
      .filter((item): item is MediaFile => item !== undefined);
    const id = draftPlaylistId ?? `playlist-${Date.now()}`;
    const updatedPlaylist = { id, name, tracks };
    const updatedPlaylists = draftPlaylistId
      ? playlists.map((item) => (item.id === id ? updatedPlaylist : item))
      : [...playlists, updatedPlaylist];
    if (!(await savePlaylists(updatedPlaylists))) return;
    setSelectedPlaylistId(id);
    setIsEditingPlaylist(false);
  };

  const deletePlaylist = (playlist: Playlist) => {
    Alert.alert('Supprimer la playlist ?', `« ${playlist.name} » sera supprimée.`, [
      { text: 'Annuler', style: 'cancel' },
      {
        text: 'Supprimer',
        style: 'destructive',
        onPress: async () => {
          const saved = await savePlaylists(playlists.filter((item) => item.id !== playlist.id));
          if (!saved) return;
          if (selectedPlaylistId === playlist.id) setSelectedPlaylistId(null);
          if (playingPlaylistId === playlist.id) setPlayingPlaylistId(null);
        },
      },
    ]);
  };

  const playPlaylist = (playlist: Playlist) => {
    if (playlist.tracks.length === 0) {
      Alert.alert('Playlist vide', 'Ajoutez des fichiers avant de lancer la lecture.');
      return;
    }
    setSelectedPlaylistId(playlist.id);
    playMedia(playlist.tracks[0], playlist.id);
  };

  useEffect(() => {
    playbackQueue.current = {
      ...playbackQueue.current,
      loopMode,
      mediaFiles,
      playingPlaylistId,
      playlists,
      selectedUri,
    };
  }, [loopMode, mediaFiles, playingPlaylistId, playlists, selectedUri]);

  useEffect(() => {
    const subscription = videoPlayer.addListener('playToEnd', () => {
      const { loopMode: currentLoopMode, mediaFiles: currentMediaFiles, playingPlaylistId: currentPlaylistId, playlists: currentPlaylists, selectedUri: currentUri } =
        playbackQueue.current;
      if (!currentUri) return;
      if (currentLoopMode === 'track') {
        const track =
          currentPlaylists
            .flatMap((playlist) => playlist.tracks)
            .find((item) => item.uri === currentUri) ??
          currentMediaFiles.find((item) => item.uri === currentUri);
        if (track) {
          playMedia(track, currentPlaylistId);
          return;
        }
      }
      if (!currentPlaylistId) return;
      const playlist = currentPlaylists.find((item) => item.id === currentPlaylistId);
      const nextTrack = playlist
        ? getNextPlaylistTrack(playlist, currentUri, currentLoopMode)
        : null;
      if (nextTrack) playMedia(nextTrack, currentPlaylistId);
    });
    return () => subscription.remove();
  }, [playMedia, videoPlayer]);

  const importMedia = async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: ['audio/*', 'video/mp4'],
        copyToCacheDirectory: true,
        multiple: true,
      });

      if (result.canceled) return;

      const imported: MediaFile[] = [];
      const unsupported: string[] = [];
      const addedAt = Date.now();

      for (const asset of result.assets) {
        const kind = getMediaKind(asset.name);
        if (!kind) {
          unsupported.push(asset.name);
          continue;
        }
        const metadata = kind === 'audio' ? await extractId3Metadata(asset.uri) : {};
        imported.push({
          uri: asset.uri,
          name: asset.name,
          kind,
          size: asset.size,
          addedAt,
          ...metadata,
        });
      }

      if (unsupported.length > 0) {
        Alert.alert(
          'Format non pris en charge',
          `Seuls les fichiers MP3 et MP4 sont acceptés. Fichier ignoré : ${unsupported.join(', ')}`,
        );
      }

      if (imported.length > 0) {
        setMediaFiles((current) => {
          const knownUris = new Set(current.map((item) => item.uri));
          return [...current, ...imported.filter((item) => !knownUris.has(item.uri))];
        });
        if (!selectedUri) playMedia(imported[0]);
        offerArtworkSearch(imported);
      }
    } catch (error) {
      Alert.alert(
        'Import impossible',
        error instanceof Error ? error.message : 'Une erreur inattendue est survenue.',
      );
    }
  };

  const toggleDraftTrack = (uri: string) => {
    setDraftTrackUris((current) =>
      current.includes(uri) ? current.filter((item) => item !== uri) : [...current, uri],
    );
  };

  const removePlaylistTrack = (playlist: Playlist, uri: string) => {
    const updatedPlaylist = {
      ...playlist,
      tracks: playlist.tracks.filter((track) => track.uri !== uri),
    };
    void savePlaylists(playlists.map((item) => (item.id === playlist.id ? updatedPlaylist : item)));
  };

  const seekAudio = (locationX: number, width: number) => {
    if (!audioStatus.duration || width <= 0) return;
    const position = Math.max(0, Math.min(locationX / width, 1));
    const positionSeconds = position * audioStatus.duration;
    void audioPlaylist.seekTo(positionSeconds);
    void player.seekTo(positionSeconds);
  };

  const toggleVisualizer = async () => {
    if (visualizerEnabled) {
      setVisualizerEnabled(false);
      setVisualizerLevels(Array(VISUALIZER_BAR_COUNT).fill(0.06));
      return;
    }
    if (!player.isAudioSamplingSupported) {
      Alert.alert('Visualiseur indisponible', 'La visualisation audio n’est pas prise en charge sur cet appareil.');
      return;
    }

    try {
      if (Platform.OS === 'android') {
        const permission = await requestRecordingPermissionsAsync();
        if (!permission.granted) {
          Alert.alert(
            'Autorisation requise',
            'Android demande l’autorisation audio pour analyser le signal de lecture. Les fichiers ne sont pas envoyés.',
          );
          return;
        }
      }
      setVisualizerEnabled(true);
    } catch (error) {
      Alert.alert(
        'Visualiseur indisponible',
        error instanceof Error ? error.message : 'Impossible d’activer l’analyse audio.',
      );
    }
  };

  return (
    <SafeAreaView style={styles.screen}>
      <StatusBar style="light" />
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <View style={styles.topBar}>
          <View style={styles.brand}>
            <View style={styles.brandMark}><Text style={styles.brandGlyph}>♫</Text></View>
            <Text style={styles.brandName}>tempo</Text>
          </View>
          <View style={styles.localBadge}>
            <View style={styles.localBadgeDot} />
            <Text style={styles.localBadgeText}>LECTEUR LOCAL</Text>
          </View>
        </View>

        <View style={styles.intro}>
          <View style={styles.introHeader}>
            <Text style={styles.eyebrow}>TON ESPACE SONORE</Text>
            <View style={styles.heroMark}>
              <Text style={styles.heroMarkGlyph}>♫</Text>
            </View>
          </View>
          <Text style={styles.title}>Ta musique,{'\n'}à ton rythme.</Text>
          <Text style={styles.subtitle}>
            Retrouve tes fichiers, crée tes playlists et écoute sans interruption.
          </Text>
          <View style={styles.heroStats}>
            <View style={styles.heroStat}>
              <Text style={styles.heroStatValue}>{mediaFiles.length}</Text>
              <Text style={styles.heroStatLabel}>FICHIERS</Text>
            </View>
            <View style={styles.heroStatDivider} />
            <View style={styles.heroStat}>
              <Text style={styles.heroStatValue}>{playlists.length}</Text>
              <Text style={styles.heroStatLabel}>PLAYLISTS</Text>
            </View>
          </View>
        </View>

        <Pressable
          accessibilityRole="button"
          onPress={importMedia}
          style={({ pressed }) => [styles.importButton, pressed && styles.pressed]}
        >
          <Text style={styles.importIcon}>＋</Text>
          <Text style={styles.importText}>Importer des fichiers</Text>
        </Pressable>
        {missingArtworkCount > 0 && (
          <Pressable
            accessibilityRole="button"
            disabled={isSearchingArtwork}
            onPress={() => void searchMissingArtwork()}
            style={({ pressed }) => [
              styles.artworkSearchButton,
              (pressed || isSearchingArtwork) && styles.pressed,
            ]}
          >
            <Text style={styles.artworkSearchIcon}>✦</Text>
            <Text style={styles.artworkSearchText}>
              {isSearchingArtwork
                ? `Recherche des pochettes… ${artworkSearchProgress}/${artworkSearchTotal}`
                : `Rechercher les pochettes manquantes (${missingArtworkCount})`}
            </Text>
          </Pressable>
        )}
        {audioFileCount > 0 && (
          <Pressable
            accessibilityRole="button"
            disabled={isSearchingArtwork}
            onPress={repairExistingArtwork}
            style={({ pressed }) => [
              styles.artworkSearchButton,
              (pressed || isSearchingArtwork) && styles.pressed,
            ]}
          >
            <Text style={styles.artworkSearchIcon}>↻</Text>
            <Text style={styles.artworkSearchText}>
              {isSearchingArtwork
                ? `Vérification des pochettes… ${artworkSearchProgress}/${artworkSearchTotal}`
                : 'Corriger les pochettes existantes'}
            </Text>
          </Pressable>
        )}

        <View style={styles.modeTabs}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: !showPlaylists }}
            onPress={() => setShowPlaylists(false)}
            style={[styles.modeTab, !showPlaylists && styles.modeTabActive]}
          >
            <Text style={[styles.modeTabText, !showPlaylists && styles.modeTabTextActive]}>
              Bibliothèque
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: showPlaylists }}
            onPress={() => setShowPlaylists(true)}
            style={[styles.modeTab, showPlaylists && styles.modeTabActive]}
          >
            <Text style={[styles.modeTabText, showPlaylists && styles.modeTabTextActive]}>
              Playlists ({playlists.length})
            </Text>
          </Pressable>
        </View>

        {!showPlaylists ? (
          <>
            <View style={styles.libraryHeader}>
              <View>
                <Text style={styles.sectionTitle}>Ma bibliothèque</Text>
                <Text style={styles.libraryCount}>
                  {mediaFiles.length} {mediaFiles.length === 1 ? 'fichier' : 'fichiers'}
                </Text>
              </View>
              <View style={styles.filters}>
                {(['all', 'audio', 'video'] as const).map((item) => {
                  const label = item === 'all' ? 'Tout' : item === 'audio' ? 'Audio' : 'Vidéo';
                  return (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ selected: filter === item }}
                      key={item}
                      onPress={() => setFilter(item)}
                      style={[styles.filterButton, filter === item && styles.filterButtonActive]}
                    >
                      <Text style={[styles.filterText, filter === item && styles.filterTextActive]}>
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
            <View style={styles.sortRow}>
              <Text style={styles.sortLabel}>TRIER PAR</Text>
              <View style={styles.sortOptions}>
                {([
                  ['added', 'Ajout récent'],
                  ['title', 'Titre A–Z'],
                ] as const).map(([mode, label]) => (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: sortMode === mode }}
                    key={mode}
                    onPress={() => setSortMode(mode)}
                    style={[styles.sortOption, sortMode === mode && styles.sortOptionActive]}
                  >
                    <Text style={[styles.sortOptionText, sortMode === mode && styles.sortOptionTextActive]}>
                      {label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
            {Platform.OS === 'android' && (
              <Pressable
                accessibilityRole="button"
                disabled={isScanning}
                onPress={() => void scanDownloads()}
                style={({ pressed }) => [styles.scanButton, pressed && styles.pressed]}
              >
                <Text style={styles.scanButtonText}>
                  {isScanning ? 'Recherche dans Téléchargements…' : 'Actualiser Téléchargements'}
                </Text>
              </Pressable>
            )}

            {visibleMedia.length === 0 ? (
              <View style={styles.emptyState}>
                <Text style={styles.emptyIcon}>♫</Text>
                <Text style={styles.emptyTitle}>
                  {mediaFiles.length === 0 ? 'Votre bibliothèque vous attend' : 'Aucun fichier ici'}
                </Text>
                <Text style={styles.emptyText}>
                  {mediaFiles.length === 0
                    ? 'Ajoutez un fichier MP3 ou MP4 depuis votre appareil pour commencer.'
                    : 'Essayez un autre filtre ou importez un nouveau fichier.'}
                </Text>
              </View>
            ) : (
              <View style={styles.trackList}>
                {visibleMedia.map((item, index) => {
                  const isSelected = selectedMedia?.uri === item.uri;
                  return (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Lire ${item.name}`}
                      key={item.uri}
                      onPress={() => playMedia(item)}
                      style={({ pressed }) => [
                        styles.trackRow,
                        isSelected && styles.trackRowSelected,
                        pressed && styles.pressed,
                      ]}
                    >
                      <TrackArtwork item={item} />
                      <View style={styles.trackInfo}>
                        <Text numberOfLines={1} style={styles.trackName}>{getDisplayTitle(item)}</Text>
                        <Text style={styles.trackMeta}>
                          {item.kind === 'audio' ? item.artist || 'AUDIO · MP3' : 'VIDÉO · MP4'}
                          {item.album && item.artist ? ` · ${item.album}` : ''}
                          {item.size ? ` · ${(item.size / (1024 * 1024)).toFixed(1)} Mo` : ''}
                        </Text>
                      </View>
                      <Text style={styles.trackIndex}>
                        {isSelected && audioStatus.playing ? '♫' : `0${index + 1}`}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            )}
          </>
        ) : isEditingPlaylist ? (
          <View style={styles.playlistPanel}>
            <Text style={styles.sectionTitle}>
              {draftPlaylistId ? 'Modifier la playlist' : 'Nouvelle playlist'}
            </Text>
            <TextInput
              accessibilityLabel="Nom de la playlist"
              onChangeText={setPlaylistName}
              placeholder="Nom de la playlist"
              placeholderTextColor="#777782"
              value={playlistName}
              style={styles.playlistInput}
            />
            <Text style={styles.playlistHint}>
              {draftTrackUris.length} fichier{draftTrackUris.length === 1 ? '' : 's'} sélectionné
              {draftTrackUris.length === 1 ? '' : 's'}
            </Text>
            {mediaFiles.length === 0 ? (
              <Text style={styles.emptyText}>Importez ou détectez des fichiers avant de les ajouter.</Text>
            ) : (
              <View style={styles.trackList}>
                {mediaFiles.map((item) => {
                  const isIncluded = draftTrackUris.includes(item.uri);
                  return (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ selected: isIncluded }}
                      key={item.uri}
                      onPress={() => toggleDraftTrack(item.uri)}
                      style={[styles.trackRow, isIncluded && styles.trackRowSelected]}
                    >
                      <TrackArtwork item={item} />
                      <Text numberOfLines={1} style={[styles.trackName, styles.draftTrackName]}>
                        {getDisplayTitle(item)}
                      </Text>
                      <Text style={styles.trackIndex}>{isIncluded ? '✓' : '+'}</Text>
                    </Pressable>
                  );
                })}
              </View>
            )}
            <View style={styles.playlistActions}>
              <Pressable onPress={() => setIsEditingPlaylist(false)} style={styles.secondaryButton}>
                <Text style={styles.secondaryButtonText}>Annuler</Text>
              </Pressable>
              <Pressable onPress={() => void savePlaylistDraft()} style={styles.primarySmallButton}>
                <Text style={styles.primarySmallButtonText}>Enregistrer</Text>
              </Pressable>
            </View>
          </View>
        ) : selectedPlaylist ? (
          <View style={styles.playlistPanel}>
            <View style={styles.playlistHeader}>
              <Pressable
                accessibilityRole="button"
                onPress={() => setSelectedPlaylistId(null)}
                style={styles.backButton}
              >
                <Text style={styles.secondaryButtonText}>‹ Playlists</Text>
              </Pressable>
              <Text style={styles.sectionTitle}>{selectedPlaylist.name}</Text>
              <Text style={styles.libraryCount}>
                {selectedPlaylist.tracks.length} fichier{selectedPlaylist.tracks.length === 1 ? '' : 's'}
              </Text>
            </View>
            <View style={styles.playlistActions}>
              <Pressable
                onPress={() => playPlaylist(selectedPlaylist)}
                style={styles.primarySmallButton}
              >
                <Text style={styles.primarySmallButtonText}>▶ Lire la playlist</Text>
              </Pressable>
              <Pressable
                onPress={() => startAddingToPlaylist(selectedPlaylist)}
                style={styles.secondaryButton}
              >
                <Text style={styles.secondaryButtonText}>＋ Ajouter</Text>
              </Pressable>
            </View>
            {selectedPlaylist.tracks.length === 0 ? (
              <View style={styles.emptyState}>
                <Text style={styles.emptyText}>Cette playlist est vide. Ajoutez vos fichiers préférés.</Text>
              </View>
            ) : (
              <View style={styles.trackList}>
                {selectedPlaylist.tracks.map((item, index) => (
                  <View key={item.uri} style={styles.trackRow}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Lire ${item.name}`}
                      onPress={() => playMedia(item, selectedPlaylist.id)}
                      style={styles.playlistTrackButton}
                    >
                      <TrackArtwork
                        item={item}
                        artworkUri={mediaFiles.find((media) => media.uri === item.uri)?.artworkUri}
                      />
                      <View style={styles.trackInfo}>
                        <Text numberOfLines={1} style={styles.trackName}>{getDisplayTitle(item)}</Text>
                        <Text style={styles.trackMeta}>{`PISTE ${index + 1}`}</Text>
                      </View>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Retirer ${item.name} de la playlist`}
                      onPress={() => removePlaylistTrack(selectedPlaylist, item.uri)}
                      style={styles.removeTrackButton}
                    >
                      <Text style={styles.secondaryButtonText}>−</Text>
                    </Pressable>
                  </View>
                ))}
              </View>
            )}
          </View>
        ) : (
          <View style={styles.playlistPanel}>
            <View style={styles.libraryHeader}>
              <Text style={styles.sectionTitle}>Mes playlists</Text>
              <Pressable onPress={startPlaylistCreation} style={styles.primarySmallButton}>
                <Text style={styles.primarySmallButtonText}>＋ Créer</Text>
              </Pressable>
            </View>
            {playlists.length === 0 ? (
              <View style={styles.emptyState}>
                <Text style={styles.emptyIcon}>♫</Text>
                <Text style={styles.emptyTitle}>Aucune playlist</Text>
                <Text style={styles.emptyText}>Créez une playlist pour rassembler vos fichiers favoris.</Text>
              </View>
            ) : (
              <View style={styles.trackList}>
                {playlists.map((playlist) => (
                  <View key={playlist.id} style={styles.playlistCard}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setSelectedPlaylistId(playlist.id)}
                      style={styles.playlistCardMain}
                    >
                      <View style={styles.playlistArtwork}>
                        <Text style={styles.trackArtworkText}>♫</Text>
                      </View>
                      <View style={styles.trackInfo}>
                        <Text numberOfLines={1} style={styles.trackName}>{playlist.name}</Text>
                        <Text style={styles.trackMeta}>
                          {playlist.tracks.length} fichier{playlist.tracks.length === 1 ? '' : 's'}
                        </Text>
                      </View>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Lire la playlist ${playlist.name}`}
                      onPress={() => playPlaylist(playlist)}
                      style={styles.playlistControl}
                    >
                      <Text style={styles.trackArtworkText}>▶</Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Supprimer la playlist ${playlist.name}`}
                      onPress={() => deletePlaylist(playlist)}
                      style={styles.playlistControl}
                    >
                      <Text style={styles.secondaryButtonText}>×</Text>
                    </Pressable>
                  </View>
                ))}
              </View>
            )}
          </View>
        )}

        {selectedMedia && (
          <View style={styles.playerCard}>
            <View style={styles.playerHeader}>
              <Text style={styles.playerEyebrow}>EN COURS DE LECTURE</Text>
              <Text style={styles.playerType}>{selectedMedia.kind === 'audio' ? 'MP3' : 'MP4'}</Text>
            </View>
            {selectedMedia.kind === 'video' ? (
              <VideoView
                contentFit="contain"
                nativeControls
                player={videoPlayer}
                style={styles.videoView}
              />
            ) : (
              <>
                <TrackArtwork item={selectedMedia} large />
                <Text numberOfLines={1} style={styles.nowPlayingTitle}>
                  {getDisplayTitle(selectedMedia)}
                </Text>
                <Text style={styles.nowPlayingArtist}>
                  {selectedMedia.artist && selectedMedia.album
                    ? `${selectedMedia.artist} · ${selectedMedia.album}`
                    : selectedMedia.artist || selectedMedia.album || 'Fichier local'}
                </Text>
                <Pressable
                  accessibilityRole="adjustable"
                  accessibilityLabel="Position dans le morceau"
                  onLayout={(event) => setProgressWidth(event.nativeEvent.layout.width)}
                  onPress={(event) => seekAudio(event.nativeEvent.locationX, progressWidth)}
                  style={styles.progressTrack}
                >
                  <View style={[styles.progressFill, { width: `${progress * 100}%` }]} />
                </Pressable>
                <View style={styles.timeRow}>
                  <Text style={styles.timeText}>{formatTime(audioStatus.currentTime)}</Text>
                  <Text style={styles.timeText}>{formatTime(audioStatus.duration)}</Text>
                </View>
                <View style={styles.visualizerHeader}>
                  <Text style={styles.visualizerLabel}>VISUALISEUR</Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: visualizerEnabled }}
                    onPress={() => void toggleVisualizer()}
                    style={styles.visualizerToggle}
                  >
                    <Text style={styles.visualizerToggleText}>
                      {visualizerEnabled ? 'Désactiver' : 'Activer'}
                    </Text>
                  </Pressable>
                </View>
                {visualizerEnabled && (
                  <View accessible accessibilityLabel="Diagramme audio en bâtonnets" style={styles.visualizerChart}>
                    <View pointerEvents="none" style={styles.visualizerGrid}>
                      <View style={styles.visualizerGridLine} />
                      <View style={styles.visualizerGridLine} />
                      <View style={styles.visualizerGridLine} />
                    </View>
                    <View style={styles.visualizerBars}>
                      {visualizerLevels.map((level, index) => (
                        <View
                          key={index}
                          style={[styles.visualizerBar, { height: `${Math.max(6, level * 100)}%` }]}
                        />
                      ))}
                    </View>
                  </View>
                )}
                <View style={styles.loopModes}>
                  {([
                    ['off', 'Désactivée'],
                    ['track', 'Morceau'],
                    ['playlist', 'Playlist'],
                  ] as const).map(([mode, label]) => (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Répétition ${label.toLowerCase()}`}
                      accessibilityState={{ selected: loopMode === mode }}
                      key={mode}
                      onPress={() => setLoopMode(mode)}
                      style={[
                        styles.loopOption,
                        loopMode === mode && styles.loopOptionActive,
                      ]}
                    >
                      <Text
                        style={[
                          styles.loopGlyph,
                          loopMode === mode && styles.loopGlyphActive,
                        ]}
                      >
                        ↻
                      </Text>
                      <Text
                        style={[
                          styles.loopOptionText,
                          loopMode === mode && styles.loopOptionTextActive,
                        ]}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  ))}
                </View>
                <View style={styles.controls}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Morceau précédent"
                    onPress={() => playAdjacentTrack(-1)}
                    style={styles.skipButton}
                  >
                    <Text style={styles.skipText}>|◀</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Reculer de 15 secondes"
                    onPress={() => {
                      const position = Math.max(0, audioStatus.currentTime - 15);
                      void audioPlaylist.seekTo(position);
                      void player.seekTo(position);
                    }}
                    style={styles.skipButton}
                  >
                    <Text style={styles.skipText}>↶15</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={audioStatus.playing ? 'Mettre en pause' : 'Lire'}
                    onPress={() => {
                      if (audioStatus.playing) {
                        audioPlaylist.pause();
                        player.pause();
                      } else {
                        audioPlaylist.play();
                        player.play();
                      }
                    }}
                    style={styles.playButton}
                  >
                    <Text style={styles.playGlyph}>{audioStatus.playing ? 'Ⅱ' : '▶'}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Avancer de 15 secondes"
                    onPress={() => {
                      const position = Math.min(audioStatus.duration, audioStatus.currentTime + 15);
                      void audioPlaylist.seekTo(position);
                      void player.seekTo(position);
                    }}
                    style={styles.skipButton}
                  >
                    <Text style={styles.skipText}>15↷</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Morceau suivant"
                    onPress={() => playAdjacentTrack(1)}
                    style={styles.skipButton}
                  >
                    <Text style={styles.skipText}>▶|</Text>
                  </Pressable>
                </View>
              </>
            )}
          </View>
        )}
        <Text style={styles.footer}>
          Lecture hors ligne · Les pochettes trouvées sont conservées sur l’appareil.
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: '#0F1016',
  },
  content: {
    paddingTop: 12,
    paddingHorizontal: 20,
    paddingBottom: 28,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  brand: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
  },
  brandMark: {
    width: 34,
    height: 34,
    borderRadius: 12,
    backgroundColor: '#F17859',
    alignItems: 'center',
    justifyContent: 'center',
  },
  brandGlyph: {
    color: '#15151B',
    fontSize: 22,
    fontWeight: '700',
  },
  brandName: {
    color: '#F6F2EE',
    fontSize: 21,
    fontWeight: '700',
    letterSpacing: -0.6,
  },
  localBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderRadius: 14,
    backgroundColor: '#1C1D25',
    borderWidth: 1,
    borderColor: '#2A2B35',
  },
  localBadgeDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: '#8DD6A8',
  },
  localBadgeText: {
    color: '#A8A6B1',
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 1.6,
  },
  intro: {
    marginTop: 26,
    marginBottom: 18,
    padding: 20,
    borderRadius: 25,
    backgroundColor: '#1A1B24',
    borderWidth: 1,
    borderColor: '#2D2E39',
    overflow: 'hidden',
  },
  introHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  heroMark: {
    width: 44,
    height: 44,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#3A2D35',
  },
  heroMarkGlyph: {
    color: '#F17859',
    fontSize: 25,
    fontWeight: '700',
  },
  eyebrow: {
    color: '#F17859',
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 1.8,
  },
  title: {
    color: '#F6F2EE',
    fontSize: 32,
    fontWeight: '700',
    lineHeight: 37,
    letterSpacing: -1.1,
    marginTop: 15,
  },
  subtitle: {
    color: '#A8A6B1',
    fontSize: 13,
    lineHeight: 19,
    marginTop: 9,
  },
  heroStats: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 18,
    marginTop: 20,
    paddingTop: 15,
    borderTopWidth: 1,
    borderTopColor: '#30313B',
  },
  heroStat: {
    minWidth: 78,
  },
  heroStatValue: {
    color: '#F6F2EE',
    fontSize: 18,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
  },
  heroStatLabel: {
    color: '#8E8D97',
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 1.2,
    marginTop: 3,
  },
  heroStatDivider: {
    height: 30,
    width: 1,
    backgroundColor: '#3A3B46',
  },
  importButton: {
    backgroundColor: '#F17859',
    minHeight: 58,
    borderRadius: 18,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 9,
    shadowColor: '#F17859',
    shadowOpacity: 0.18,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 6 },
    elevation: 3,
  },
  importIcon: {
    color: '#17151A',
    fontSize: 25,
    lineHeight: 27,
  },
  importText: {
    color: '#17151A',
    fontWeight: '700',
    fontSize: 15,
  },
  artworkSearchButton: {
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    marginTop: 10,
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 12,
    backgroundColor: '#22232D',
    borderWidth: 1,
    borderColor: '#343540',
  },
  artworkSearchIcon: {
    color: '#F17859',
    fontSize: 14,
  },
  artworkSearchText: {
    color: '#D5D2D1',
    fontSize: 11,
    fontWeight: '600',
  },
  modeTabs: {
    flexDirection: 'row',
    backgroundColor: '#1C1D25',
    borderRadius: 14,
    padding: 4,
    marginTop: 24,
  },
  modeTab: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 38,
    borderRadius: 11,
  },
  modeTabActive: {
    backgroundColor: '#39313A',
  },
  modeTabText: {
    color: '#8E8D97',
    fontSize: 12,
    fontWeight: '600',
  },
  modeTabTextActive: {
    color: '#F6F2EE',
  },
  pressed: {
    opacity: 0.78,
  },
  scanButton: {
    alignSelf: 'flex-start',
    borderRadius: 12,
    backgroundColor: '#1C1D25',
    paddingHorizontal: 12,
    paddingVertical: 9,
    marginBottom: 13,
  },
  scanButtonText: {
    color: '#C5C2C5',
    fontSize: 11,
    fontWeight: '600',
  },
  libraryHeader: {
    marginTop: 33,
    marginBottom: 13,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sectionTitle: {
    color: '#F6F2EE',
    fontSize: 18,
    fontWeight: '700',
  },
  libraryCount: {
    color: '#8E8D97',
    fontSize: 12,
    marginTop: 3,
  },
  sortRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: -2,
    marginBottom: 13,
    gap: 8,
  },
  sortLabel: {
    color: '#777984',
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 1.1,
  },
  sortOptions: {
    flexDirection: 'row',
    gap: 4,
    padding: 3,
    borderRadius: 13,
    backgroundColor: '#1C1D25',
  },
  sortOption: {
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 10,
  },
  sortOptionActive: {
    backgroundColor: '#39313A',
  },
  sortOptionText: {
    color: '#8E8D97',
    fontSize: 10,
    fontWeight: '600',
  },
  sortOptionTextActive: {
    color: '#F6F2EE',
  },
  filters: {
    flexDirection: 'row',
    gap: 5,
  },
  filterButton: {
    paddingVertical: 7,
    paddingHorizontal: 10,
    borderRadius: 12,
  },
  filterButtonActive: {
    backgroundColor: '#292932',
  },
  filterText: {
    color: '#8E8D97',
    fontSize: 11,
    fontWeight: '600',
  },
  filterTextActive: {
    color: '#F6F2EE',
  },
  emptyState: {
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#2A2B34',
    borderStyle: 'dashed',
    borderRadius: 19,
    minHeight: 175,
    padding: 22,
  },
  emptyIcon: {
    color: '#F17859',
    fontSize: 30,
    marginBottom: 9,
  },
  emptyTitle: {
    color: '#E8E4E2',
    fontSize: 14,
    fontWeight: '700',
  },
  emptyText: {
    color: '#8E8D97',
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
    marginTop: 6,
    maxWidth: 260,
  },
  trackList: {
    gap: 8,
  },
  trackRow: {
    minHeight: 68,
    borderRadius: 16,
    backgroundColor: '#1C1D25',
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 11,
    paddingVertical: 9,
    gap: 12,
  },
  trackRowSelected: {
    backgroundColor: '#29252A',
    borderColor: '#603A34',
    borderWidth: 1,
  },
  trackArtwork: {
    width: 48,
    height: 48,
    borderRadius: 13,
    backgroundColor: '#39313A',
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
    overflow: 'hidden',
  },
  trackArtworkImage: {
    width: 48,
    height: 48,
    borderRadius: 13,
    backgroundColor: '#39313A',
  },
  artworkOrb: {
    position: 'absolute',
    top: -12,
    right: -9,
    width: 38,
    height: 38,
    borderRadius: 19,
    opacity: 0.82,
  },
  artworkStripe: {
    position: 'absolute',
    left: 10,
    bottom: -19,
    width: 13,
    height: 72,
    borderRadius: 7,
    opacity: 0.75,
    transform: [{ rotate: '32deg' }],
  },
  artworkInitials: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '800',
    letterSpacing: 0.7,
    zIndex: 1,
  },
  trackArtworkText: {
    color: '#F17859',
    fontSize: 21,
    fontWeight: '700',
  },
  artworkType: {
    position: 'absolute',
    right: 4,
    bottom: 4,
    color: '#FFFFFF',
    fontSize: 6,
    fontWeight: '700',
    letterSpacing: 0.5,
    opacity: 0.82,
  },
  largeArtwork: {
    alignSelf: 'center',
    width: 174,
    height: 174,
    borderRadius: 25,
    marginBottom: 18,
  },
  largeArtworkImage: {
    alignSelf: 'center',
    width: 174,
    height: 174,
    borderRadius: 25,
    backgroundColor: '#39313A',
    marginBottom: 18,
  },
  largeArtworkInitials: {
    fontSize: 54,
    letterSpacing: 2,
  },
  largeArtworkType: {
    right: 12,
    bottom: 10,
    fontSize: 10,
  },
  trackInfo: {
    flex: 1,
    minWidth: 0,
  },
  trackName: {
    color: '#F1EEEC',
    fontSize: 13,
    fontWeight: '600',
  },
  trackMeta: {
    color: '#8E8D97',
    fontSize: 9,
    letterSpacing: 1.1,
    marginTop: 5,
  },
  trackIndex: {
    color: '#8E8D97',
    fontSize: 12,
    minWidth: 20,
    textAlign: 'right',
  },
  playlistPanel: {
    marginTop: 24,
  },
  playlistInput: {
    minHeight: 48,
    borderRadius: 13,
    borderWidth: 1,
    borderColor: '#393A44',
    backgroundColor: '#1C1D25',
    color: '#F6F2EE',
    paddingHorizontal: 14,
    marginTop: 14,
    marginBottom: 12,
  },
  playlistHint: {
    color: '#A8A6B1',
    fontSize: 11,
    marginBottom: 10,
  },
  draftTrackName: {
    flex: 1,
  },
  playlistActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 9,
    marginTop: 14,
    marginBottom: 12,
  },
  primarySmallButton: {
    minHeight: 39,
    paddingHorizontal: 13,
    borderRadius: 12,
    backgroundColor: '#F17859',
    alignItems: 'center',
    justifyContent: 'center',
  },
  primarySmallButtonText: {
    color: '#17151A',
    fontWeight: '700',
    fontSize: 12,
  },
  secondaryButton: {
    minHeight: 39,
    paddingHorizontal: 13,
    borderRadius: 12,
    backgroundColor: '#292932',
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryButtonText: {
    color: '#C5C2C5',
    fontWeight: '600',
    fontSize: 12,
  },
  playlistHeader: {
    gap: 7,
    marginBottom: 12,
  },
  backButton: {
    alignSelf: 'flex-start',
    paddingVertical: 5,
    paddingRight: 10,
  },
  playlistTrackButton: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minWidth: 0,
  },
  removeTrackButton: {
    width: 36,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playlistCard: {
    minHeight: 68,
    borderRadius: 16,
    backgroundColor: '#1C1D25',
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 11,
    paddingVertical: 9,
    gap: 8,
  },
  playlistCardMain: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minWidth: 0,
  },
  playlistArtwork: {
    width: 48,
    height: 48,
    borderRadius: 13,
    backgroundColor: '#45343B',
    alignItems: 'center',
    justifyContent: 'center',
  },
  playlistControl: {
    width: 38,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playerCard: {
    marginTop: 29,
    padding: 18,
    borderRadius: 23,
    backgroundColor: '#1C1D25',
    borderWidth: 1,
    borderColor: '#2D2E39',
  },
  playerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 16,
  },
  playerEyebrow: {
    color: '#A8A6B1',
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 1.5,
  },
  playerType: {
    color: '#F17859',
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 1.2,
  },
  nowPlayingTitle: {
    color: '#F6F2EE',
    fontSize: 16,
    fontWeight: '700',
    textAlign: 'center',
  },
  nowPlayingArtist: {
    color: '#A8A6B1',
    fontSize: 12,
    textAlign: 'center',
    marginTop: 5,
    marginBottom: 21,
  },
  progressTrack: {
    height: 5,
    borderRadius: 4,
    backgroundColor: '#3A3A43',
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 4,
    backgroundColor: '#F17859',
  },
  timeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 8,
  },
  timeText: {
    color: '#8E8D97',
    fontSize: 10,
    fontVariant: ['tabular-nums'],
  },
  visualizerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 16,
  },
  visualizerLabel: {
    color: '#777984',
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 1.2,
  },
  visualizerToggle: {
    borderRadius: 10,
    backgroundColor: '#292932',
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  visualizerToggleText: {
    color: '#E8E4E2',
    fontSize: 10,
    fontWeight: '600',
  },
  visualizerChart: {
    height: 88,
    marginTop: 7,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#343540',
    backgroundColor: '#171820',
    overflow: 'hidden',
  },
  visualizerGrid: {
    ...StyleSheet.absoluteFill,
    top: 10,
    bottom: 10,
    justifyContent: 'space-around',
  },
  visualizerGridLine: {
    height: 1,
    backgroundColor: '#292A34',
  },
  visualizerBars: {
    position: 'absolute',
    top: 10,
    right: 9,
    bottom: 10,
    left: 9,
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
  },
  visualizerBar: {
    width: 4,
    borderTopLeftRadius: 3,
    borderTopRightRadius: 3,
    backgroundColor: '#F17859',
  },
  controls: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 18,
    marginTop: 15,
  },
  skipButton: {
    width: 40,
    height: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  skipText: {
    color: '#C5C2C5',
    fontSize: 13,
    fontWeight: '600',
  },
  loopModes: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 8,
    marginTop: 16,
  },
  loopOption: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 17,
    borderWidth: 1,
    borderColor: '#3A3A43',
  },
  loopOptionActive: {
    backgroundColor: '#292932',
    borderColor: '#F17859',
  },
  loopGlyph: {
    color: '#A8A6B1',
    fontSize: 15,
    fontWeight: '700',
  },
  loopGlyphActive: {
    color: '#F17859',
  },
  loopOptionText: {
    color: '#A8A6B1',
    fontSize: 10,
    fontWeight: '600',
  },
  loopOptionTextActive: {
    color: '#F6F2EE',
  },
  playButton: {
    width: 58,
    height: 58,
    borderRadius: 29,
    backgroundColor: '#F17859',
    alignItems: 'center',
    justifyContent: 'center',
  },
  playGlyph: {
    color: '#17151A',
    fontSize: 22,
    fontWeight: '700',
  },
  videoView: {
    width: '100%',
    aspectRatio: 16 / 9,
    borderRadius: 14,
    backgroundColor: '#08090B',
  },
  footer: {
    color: '#777782',
    fontSize: 11,
    textAlign: 'center',
    marginTop: 24,
  },
});
