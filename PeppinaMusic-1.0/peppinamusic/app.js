const DB_NAME = 'peppinamusic-db';
const DB_VERSION = 1;

let db;
let tracks = [];
let localTracks = [];
let cloudTracks = [];
let playlists = [];
let currentTrack = null;
let currentLyrics = [];
let currentLyricsSynced = false;
let lyricsRequestId = 0;
const lyricsCache = new Map();
let currentUrl = null;
let queue = [];
let queueIndex = -1;
let upNext = []; 
let shuffle = false;
let repeat = false;
let cloudUrl = localStorage.getItem('pm-cloud-url') ||
  'https://peppinamusic-api.eman-lee-bartolo1406.workers.dev';

const $ = id => document.getElementById(id);
const audio = $('audio');

// =========================================
// LISTENING STATISTICS TRACKER
// =========================================

let listeningSession = null;

function startListeningSession() {
  if (!currentTrack || listeningSession) return;

  const track = currentTrack;

  // Use the cloud ID for cloud songs.
  // Local songs with matching metadata share one statistics identity.
  const trackId = track.source === 'cloud'
    ? 'cloud-' + track.cloudId
    : 'local-' + [
        track.title,
        track.artist || 'Unknown artist',
        track.album || ''
      ].map(value => String(value).trim().toLowerCase()).join('|');

  listeningSession = {
    id: uid(),
    trackId,
    title: track.title || 'Unknown title',
    artist: track.artist || 'Unknown artist',
    album: track.album || '',
    source: track.source === 'cloud' ? 'cloud' : 'local',
    playedAt: Date.now(),
    secondsListened: 0,
    lastTickAt: Date.now()
  };
}

function updateListeningTime() {
  if (!listeningSession || audio.paused) return;

  const now = Date.now();
  const elapsed = (now - listeningSession.lastTickAt) / 1000;

  // Avoid counting large gaps caused by background browser throttling.
  if (elapsed > 0 && elapsed <= 2) {
    listeningSession.secondsListened += elapsed;
  }

  listeningSession.lastTickAt = now;
}

async function finishListeningSession() {
  if (!listeningSession) return;

  const session = listeningSession;
  listeningSession = null;

  try {
    await cloudRequest('/api/stats', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        id: session.id,
        trackId: session.trackId,
        title: session.title,
        artist: session.artist,
        album: session.album,
        source: session.source,
        playedAt: session.playedAt,
        secondsListened: Math.floor(session.secondsListened)
      })
    });
  } catch (error) {
    console.warn('Could not save listening statistics:', error);
  }
}


const openDB = () => new Promise((resolve, reject) => {
  const req = indexedDB.open(DB_NAME, DB_VERSION);

  req.onupgradeneeded = () => {
    const d = req.result;
    if (!d.objectStoreNames.contains('tracks'))
      d.createObjectStore('tracks', { keyPath: 'id' });
    if (!d.objectStoreNames.contains('playlists'))
      d.createObjectStore('playlists', { keyPath: 'id' });
  };

  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

const store = (name, mode = 'readonly') =>
  db.transaction(name, mode).objectStore(name);

const all = name => new Promise((resolve, reject) => {
  const r = store(name).getAll();
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});

const put = (name, value) => new Promise((resolve, reject) => {
  const tx = db.transaction(name, 'readwrite');
  tx.objectStore(name).put(value);
  tx.oncomplete = resolve;
  tx.onerror = () => reject(tx.error);
});

const del = (name, key) => new Promise((resolve, reject) => {
  const tx = db.transaction(name, 'readwrite');
  tx.objectStore(name).delete(key);
  tx.oncomplete = resolve;
  tx.onerror = () => reject(tx.error);
});

const uid = () => crypto.randomUUID
  ? crypto.randomUUID()
  : Date.now().toString(36) + Math.random().toString(36).slice(2);

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}[c]));

function toast(msg) {
  const t = $('toast');
  if (!t) {
    console.warn(msg);
    return;
  }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2600);
}

function fmt(sec) {
  if (!Number.isFinite(Number(sec))) return '0:00';
  return Math.floor(sec / 60) + ':' +
    String(Math.floor(sec % 60)).padStart(2, '0');
}

function coverClass(i) {
  return 'c' + (i % 4 + 1);
}

function trackRow(t, i) {
  return `<div class="track-row" data-track="${esc(t.id)}">
    <div class="cover ${coverClass(i)}">
      ${t.artwork ? `<img src="${esc(t.artwork)}" alt="">` : '♫'}
    </div>
    <button class="track-meta" data-play="${esc(t.id)}">
      <strong>${esc(t.title)}</strong>
      <span>${esc(t.artist || 'Unknown artist')}${t.source === 'cloud' ? ' · Cloud' : ''}</span>
    </button>
    <span class="track-duration">${t.duration ? fmt(t.duration) : '—'}</span>
    <button class="track-more" data-more="${esc(t.id)}" aria-label="Track options">···</button>
  </div>`;
}


// CLOUD REQUESTS
// Includes server diagnostics in errors so API routing problems are visible.
async function cloudRequest(path, opts = {}) {
  let res;

  try {
    res = await fetch(path, {
      ...opts,
      credentials: 'include'
    });
  } catch (error) {
    throw new Error(
      `Network request failed for ${path}: ${error.message || 'Check your connection.'}`
    );
  }

  if (!res.ok) {
    let message = '';
    let diagnostic = '';

    try {
      const data = await res.clone().json();
      message = data.error || '';

      const details = [];
      if (data.receivedPath) {
        details.push(`Worker received path: ${data.receivedPath}`);
      }
      if (data.receivedMethod) {
        details.push(`Worker received method: ${data.receivedMethod}`);
      }
      if (data.details) {
        details.push(`Server details: ${data.details}`);
      }
      if (details.length) {
        diagnostic = '\n' + details.join('\n');
      }
    } catch {
      message = (await res.text()).slice(0, 500);
    }

    const status = `${res.status}${res.statusText ? ' ' + res.statusText : ''}`;
    throw new Error(
      `${message || 'Cloud request failed'} (HTTP ${status})${diagnostic}`
    );
  }

  return res;
}


// LOAD CLOUD TRACKS
async function fetchCloudTracks() {
  try {
    const r = await cloudRequest('/api/tracks');
    
const data = await r.json();

let favoriteIds = new Set();
let cloudFavoritesLoaded = false;

try {
  const favoritesResponse = await cloudRequest('/api/favorites');
  const favoritesData = await favoritesResponse.json();

  favoriteIds = new Set(
    (favoritesData.favorites || []).map(String)
  );

  cloudFavoritesLoaded = true;
} catch (error) {
  console.warn('Could not load cloud favourites:', error);
}

const savedCloudTracks = localTracks.filter(t =>
  t.source === 'cloud-saved'
);


    cloudTracks = (data.tracks || []).map(t => {
      const cloudId = String(t.id);
      const saved = savedCloudTracks.find(
        x => x.cloudId === cloudId
      );

      return {
        ...t,
        id: 'cloud-' + cloudId,
        cloudId,
        title: t.title || t.name || 'Untitled',
        artist: t.artist || 'Unknown artist',
        album: t.album || '',
        duration: Number(t.duration) || 0,
        artwork: t.artworkUrl || (t.artwork_key ? '/api/artwork/' + encodeURIComponent(t.artwork_key) : null) || t.artwork || null,
        source: 'cloud',
       liked: cloudFavoritesLoaded
  ? favoriteIds.has(cloudId)
  : saved ? !!saved.liked : false,
        addedAt: saved?.addedAt ||
          (t.date_added ? new Date(t.date_added).getTime() : 0)
      };
    });

  } catch (e) {
    // A user who is not signed in can still use local music.
    cloudTracks = [];
  }
}

// RENDER MAIN LIBRARY
function render() {
  const recent = [...tracks].sort(
    (a, b) => (b.addedAt || 0) - (a.addedAt || 0)
  );

  $('recentTracks').innerHTML = recent.length
    ? recent.slice(0, 5).map(trackRow).join('')
    : `<div class="empty-state compact">
        <div class="empty-icon">♫</div>
        <div><strong>Your music starts here</strong>
        <p>Import a few songs to fill this space.</p></div>
      </div>`;

  $('libraryTracks').innerHTML = tracks.length
    ? tracks.map(trackRow).join('')
    : `<div class="empty-state">
        <div class="empty-icon">♫</div>
        <div><strong>Your library is empty</strong>
        <p>Tap Import music to add audio files from this device.</p></div>
      </div>`;

  const liked = tracks.filter(t => t.liked);

  $('favoriteTracks').innerHTML = liked.length
    ? liked.map(trackRow).join('')
    : `<div class="empty-state">
        <div class="empty-icon">♥</div>
        <div><strong>No liked songs yet</strong>
        <p>Tap the heart beside a track to save it here.</p></div>
      </div>`;

  $('libraryCount').textContent =
    `${tracks.length} ${tracks.length === 1 ? 'track' : 'tracks'}`;

  $('favoritesCount').textContent =
    `${liked.length} ${liked.length === 1 ? 'track' : 'tracks'}`;

  $('likedCount').textContent = `${liked.length} tracks`;

  $('playlistCount').textContent = playlists.length
    ? `${playlists.length} playlists`
    : 'Create your first';

  $('playlistTotal').textContent =
    `${playlists.length} ${playlists.length === 1 ? 'playlist' : 'playlists'}`;

  $('playlistGrid').innerHTML = playlists.length
    ? playlists.map((p, i) => `
      <button class="playlist-card-item" data-open-playlist="${esc(p.id)}">
        
<div class="playlist-art" style="background:${
  [
    'linear-gradient(145deg,#526b3e,#1d2b22)',
    'linear-gradient(145deg,#76546c,#34283c)',
    'linear-gradient(145deg,#9a714c,#3e3028)',
    'linear-gradient(145deg,#416b80,#243343)'
  ][i % 4]
}">
  ${p.artworkUrl
    ? `<img src="${esc(p.artworkUrl)}" alt="Playlist cover">`
    : '♫'}
</div>

        <strong>${esc(p.name)}</strong>
        <small>${p.trackIds.length} tracks</small>
      </button>`).join('')
    : `<div class="empty-state" style="grid-column:1/-1">
        <div class="empty-icon">♫</div>
        <div><strong>No playlists yet</strong>
        <p>Create a playlist and add tracks from your library.</p></div>
      </div>`;

  if (currentTrack) updatePlayerUI();

  const localCount = localTracks.filter(
    t => t.source !== 'cloud-saved' || t.blob
  ).filter(t => t.blob).length;

  $('storageInfo').textContent =
    `${localCount} tracks stored in this browser. Your original files remain on your device.`;
}


async function loadData() {
  localTracks = await all('tracks');

  await fetchCloudTracks();
  await loadCloudPlaylists();

  // Keep local tracks and cloud tracks together.
  const localMusic = localTracks.filter(
    t => t.source !== 'cloud-saved'
  );

  tracks = [...localMusic, ...cloudTracks];

  tracks.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));

  render();
}

// LOAD AND SYNCHRONISE PLAYLISTS
async function loadCloudPlaylists() {
  const localPlaylists = await all('playlists');

  try {
    const response = await cloudRequest('/api/playlists');
    const data = await response.json();

    const remotePlaylists = data.playlists || [];
    const remoteIds = new Set(
      remotePlaylists.map(p => String(p.id))
    );

    // Upload existing local playlists that are not in the cloud.
    for (const p of localPlaylists) {
      if (!remoteIds.has(String(p.id))) {
        await cloudRequest('/api/playlists', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: p.id,
            name: p.name,
            trackIds: p.trackIds || []
          })
        });

        remotePlaylists.push(p);
      }
    }

    // Use cloud playlists as the shared version on every device.
    playlists = remotePlaylists.map(p => ({
  id: String(p.id),
  name: p.name,
  trackIds: p.trackIds || [],
  artworkUrl: p.artworkUrl || null,
  createdAt: Number(p.created_at || p.createdAt) || Date.now()
}));

    // Keep a local copy for offline access.
    for (const p of playlists) {
      await put('playlists', p);
    }

  } catch (error) {
    console.warn('Could not synchronise cloud playlists:', error);
    playlists = localPlaylists;
  }
}


function showView(name) {
  document.querySelectorAll('.view').forEach(v =>
    v.classList.toggle('active', v.id === 'view-' + name)
  );

  document.querySelectorAll('.nav-item').forEach(b =>
    b.classList.toggle('active', b.dataset.view === name)
  );

  $('searchPanel').classList.add('hidden');

  $('searchInput').value = '';
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// IMPORT LOCAL MUSIC
async function importFiles(files) {
  const list = [...files].filter(f =>
    f.type.startsWith('audio/') ||
    /\.(mp3|flac|wav|m4a|aac|ogg|opus)$/i.test(f.name)
  );

  if (!list.length) {
    toast('Choose an audio file to import');
    return;
  }

  let added = 0;

  for (const f of list) {
    const name = f.name.replace(/\.[^.]+$/, '');

    await put('tracks', {
      id: uid(),
      title: name,
      artist: 'Unknown artist',
      album: '',
      duration: 0,
      mime: f.type || 'audio/mpeg',
      size: f.size,
      blob: f,
      liked: false,
      addedAt: Date.now(),
      source: 'local'
    });

    added++;
  }

  await loadData();
  toast(`${added} ${added === 1 ? 'track' : 'tracks'} added to your library`);
}


function showLyricsMessage(status, message) {
  $('lyricsStatus').textContent = status;

  const placeholder =
    `<p class="lyrics-placeholder">${esc(message)}</p>`;

  $('lyricsContent').innerHTML = placeholder;
  $('fullscreenLyricsContent').innerHTML = placeholder;
}


function parseLrcLyrics(lrc) {
  const lines = [];

  for (const rawLine of lrc.split(/\r?\n/)) {
    const matches = [
      ...rawLine.matchAll(/\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g)
    ];

    if (!matches.length) continue;

    const text = rawLine.replace(/\[[^\]]+\]/g, '').trim();

    if (!text) continue;

    for (const match of matches) {
      const fraction = match[3] || '0';
      const milliseconds = Number(fraction.padEnd(3, '0'));

      const time =
        Number(match[1]) * 60 +
        Number(match[2]) +
        milliseconds / 1000;

      lines.push({ time, text });
    }
  }

  return lines.sort((a, b) => a.time - b.time);
}


function renderLyrics(result) {
  currentLyrics = result.lines;
  currentLyricsSynced = result.synced;

  if (!currentLyrics.length) {
    showLyricsMessage('NOT AVAILABLE', 'No lyrics available.');
    return;
  }

  $('lyricsStatus').textContent = currentLyricsSynced
    ? 'SYNCED LYRICS'
    : 'PLAIN LYRICS';

  const lyricsHTML = currentLyrics
    .map((line, index) =>
      `<p data-lyric-index="${index}">${esc(line.text)}</p>`
    )
    .join('');

  $('lyricsContent').innerHTML = lyricsHTML;
  $('fullscreenLyricsContent').innerHTML = lyricsHTML;

  $('lyricsContent').scrollTop = 0;
  $('fullscreenLyricsContent').scrollTop = 0;
}

async function loadLyrics(track) {
  const requestId = ++lyricsRequestId;

  currentLyrics = [];
  currentLyricsSynced = false;

  showLyricsMessage('SEARCHING...', 'Searching for lyrics...');

  if (!track.title || !track.artist ||
      track.artist === 'Unknown artist') {
    showLyricsMessage('NOT AVAILABLE', 'Song or artist information is missing.');
    return;
  }

  const cacheKey = [
    track.title,
    track.artist,
    track.album || ''
  ].join('|').toLowerCase();

  if (lyricsCache.has(cacheKey)) {
    renderLyrics(lyricsCache.get(cacheKey));
    return;
  }

  try {
    const params = new URLSearchParams({
      track_name: track.title,
      artist_name: track.artist
    });

    if (track.album) {
      params.set('album_name', track.album);
    }

    const duration = Number(audio.duration) ||
      Number(track.duration);

    if (Number.isFinite(duration) && duration > 0) {
      params.set('duration', String(Math.round(duration)));
    }

    const response = await fetch(
      `https://lrclib.net/api/get?${params.toString()}`,
      {
        headers: {
          'X-User-Agent': 'PeppinaMusic/1.0'
        }
      }
    );

    if (requestId !== lyricsRequestId) return;

    if (response.status === 404) {
      showLyricsMessage('NOT FOUND', 'No lyrics found for this song.');
      return;
    }

    if (response.status === 429) {
      showLyricsMessage('PLEASE WAIT', 'Lyrics service is temporarily busy.');
      return;
    }

    if (!response.ok) {
      throw new Error('Lyrics request failed');
    }

    const data = await response.json();

    let result;

    const syncedLines = parseLrcLyrics(data.syncedLyrics || '');

    if (syncedLines.length) {
      result = {
        lines: syncedLines,
        synced: true
      };
    } else if (data.plainLyrics) {
      result = {
        lines: data.plainLyrics
          .split(/\r?\n/)
          .filter(line => line.trim())
          .map(line => ({ text: line, time: null })),
        synced: false
      };
    } else {
      showLyricsMessage('NOT AVAILABLE', 'No lyrics available.');
      return;
    }

    if (requestId !== lyricsRequestId) return;

    lyricsCache.set(cacheKey, result);
    renderLyrics(result);

  } catch (error) {
    if (requestId !== lyricsRequestId) return;

    console.error('Lyrics error:', error);
    showLyricsMessage('ERROR', 'Could not load lyrics. Please try again.');
  }
}

function updateActiveLyric() {
  if (!currentLyricsSynced || !currentLyrics.length || !currentTrack) {
    return;
  }

  let activeIndex = -1;

  for (let i = 0; i < currentLyrics.length; i++) {
    if (currentLyrics[i].time <= audio.currentTime) {
      activeIndex = i;
    } else {
      break;
    }
  }

  if (activeIndex < 0) return;

  // Update and scroll each lyrics view independently.
  const containers = [
    $('lyricsContent'),
    $('fullscreenLyricsContent')
  ];

  containers.forEach(content => {
    const activeElement = content.querySelector(
      `[data-lyric-index="${activeIndex}"]`
    );

    if (!activeElement) return;

    const alreadyActive = activeElement.classList.contains('active');

    content.querySelector('.active')?.classList.remove('active');
    activeElement.classList.add('active');

    if (alreadyActive) return;

    const linePosition =
      activeElement.getBoundingClientRect().top -
      content.getBoundingClientRect().top +
      content.scrollTop;

    const targetPosition =
      linePosition -
      (content.clientHeight / 2) +
      (activeElement.offsetHeight / 2);

    content.scrollTo({
      top: Math.max(0, targetPosition),
      behavior: 'smooth'
    });
  });
}



// PLAY TRACK
function playTrack(id, list = tracks, preserveQueue = false) {
  const t = list.find(x => x.id === id) ||
    tracks.find(x => x.id === id);

  if (!t) return;
    finishListeningSession();

  // Cloud tracks are downloaded temporarily for playback.
if (t.source === 'cloud' && !t.blob) {
  cloudPlay(t.cloudId, preserveQueue);
  return;
}

  currentTrack = t;

  if (currentUrl) URL.revokeObjectURL(currentUrl);

  if (t.blob) {
    currentUrl = URL.createObjectURL(t.blob);
    audio.src = currentUrl;
  } else if (t.cloudUrl) {
    currentUrl = null;
    audio.src = t.cloudUrl;
  } else {
    toast('This track is not available on this device');
    return;
  }

if (!preserveQueue) {
  queue = list.map(x => x.id);
  queueIndex = queue.indexOf(t.id);
}

  audio.play().catch(() => toast('Tap play to start audio'));

  $('miniPlayer').classList.remove('hidden');
  $('playerOverlay').classList.remove('hidden');

  updatePlayerUI();
  loadLyrics(t);
}

function updatePlayerUI() {
  if (!currentTrack) return;

  const t = currentTrack;

  $('miniTitle').textContent = t.title;
  $('miniArtist').textContent = t.artist || 'Unknown artist';
  $('playerTitle').textContent = t.title;
  $('playerArtist').textContent = t.artist || 'Unknown artist';

  $('miniLike').textContent = t.liked ? '♥' : '♡';
  $('playerLike').textContent = t.liked ? '♥' : '♡';

  $('miniPlay').innerHTML = audio.paused
    ? '<svg viewBox="0 0 24 24"><path d="m8 5 12 7-12 7z"/></svg>'
    : 'Ⅱ';

  $('bigPlay').innerHTML = audio.paused
    ? '<svg viewBox="0 0 24 24"><path d="m8 5 12 7-12 7z"/></svg>'
    : 'Ⅱ';

  $('playerArt').innerHTML = t.artwork
    ? `<img src="${esc(t.artwork)}" alt="Album artwork">`
    : '♫';

  $('miniOpen').textContent = t.artwork ? '' : '♫';

  $('miniOpen').style.background = t.artwork
    ? `center/cover url("${t.artwork}")`
    : 'linear-gradient(145deg,#bd2949,#431421)';

  $('playingFrom').textContent =
    t.source === 'cloud' || t.source === 'cloud-saved'
      ? 'PEPPINAMUSIC CLOUD'
      : 'PEPPINAMUSIC LIBRARY';
    updateMediaSession();
}


function updateMediaSession() {
  if (!('mediaSession' in navigator) || !currentTrack) return;

  const t = currentTrack;

  const artwork = t.artwork
    ? [{
        src: t.artwork,
        sizes: '512x512',
        type: 'image/jpeg'
      }]
    : [];

  navigator.mediaSession.metadata = new MediaMetadata({
    title: t.title || 'Unknown song',
    artist: t.artist || 'Unknown artist',
    album: t.album || 'PeppinaMusic',
    artwork
  });

  navigator.mediaSession.playbackState =
    audio.paused ? 'paused' : 'playing';

  const setHandler = (action, handler) => {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch (error) {
      // Ignore actions not supported by this browser.
    }
  };

  setHandler('play', () => {
    audio.play().catch(() => {});
  });

  setHandler('pause', () => {
    audio.pause();
  });

  setHandler('previoustrack', () => {
    if (audio.currentTime > 3) {
      audio.currentTime = 0;
    } else {
      nextTrack(-1);
    }
  });

  setHandler('nexttrack', () => {
    nextTrack(1);
  });

  setHandler('seekto', details => {
    if (details.seekTime != null) {
      audio.currentTime = details.seekTime;
    }
  });
}


function togglePlay() {
  if (!currentTrack) {
    toast('Choose a song from your library first');
    return;
  }

  if (audio.paused) audio.play().catch(() => {});
  else audio.pause();

  updatePlayerUI();
}


async function toggleLike() {
  if (!currentTrack) return;

  const previousLiked = currentTrack.liked;
  const newLiked = !previousLiked;

  try {
    if (currentTrack.source === 'cloud') {
      const cloudId = currentTrack.cloudId;

      if (newLiked) {
        await cloudRequest('/api/favorites', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ trackId: cloudId })
        });
      } else {
        await cloudRequest(
          '/api/favorites/' + encodeURIComponent(cloudId),
          { method: 'DELETE' }
        );
      }

      currentTrack.liked = newLiked;
      await loadData();
      toast(newLiked ? 'Added to favourites' : 'Removed from favourites');

    } else {
      currentTrack.liked = newLiked;
      await put('tracks', currentTrack);
      await loadData();
      toast(newLiked ? 'Added to favourites' : 'Removed from favourites');
    }

    updatePlayerUI();

  } catch (error) {
    currentTrack.liked = previousLiked;
    updatePlayerUI();
    toast('Could not update favourite: ' + error.message);
  }
}



function nextTrack(direction = 1) {
  // Play manually queued songs before continuing the normal list.
  if (direction === 1 && upNext.length) {
    const nextId = upNext.shift();

    renderUpNext();
   playTrack(nextId, tracks, true);
    return;
  }

  if (!queue.length) return;

  let idx;

  if (shuffle) {
    idx = Math.floor(Math.random() * queue.length);
  } else {
    idx = (queueIndex + direction + queue.length) % queue.length;
  }

  playTrack(queue[idx], tracks);
}


function renderUpNext() {
  const container = $('queueTracks');
  if (!container) return;

  if (!upNext.length) {
    container.innerHTML = `
      <div class="empty-state compact">
        <div class="empty-icon">♫</div>
        <div>
          <strong>Your queue is empty</strong>
          <p>Add songs to decide what plays next.</p>
        </div>
      </div>
    `;
    return;
  }

  container.innerHTML = upNext.map((id, index) => {
    const t = tracks.find(x => x.id === id);
    if (!t) return '';

    return `
      <div class="queue-row">
        <div class="queue-number">${index + 1}</div>
        <div class="queue-song">
          <strong>${esc(t.title)}</strong>
          <span>${esc(t.artist || 'Unknown artist')}</span>
        </div>
        <button data-queue-action="up" data-queue-index="${index}" aria-label="Move up">↑</button>
        <button data-queue-action="down" data-queue-index="${index}" aria-label="Move down">↓</button>
        <button data-queue-action="remove" data-queue-index="${index}" aria-label="Remove">✕</button>
      </div>
    `;
  }).join('');
}


function addToUpNext(id) {
  if (!tracks.some(t => t.id === id)) return;

  if (id === currentTrack?.id || upNext.includes(id)) {
    toast('Song is already playing or queued');
    return;
  }

  upNext.push(id);
  renderUpNext();
  toast('Added to Up Next');
}


function moveQueueItem(index, direction) {
  const newIndex = index + direction;

  if (
    newIndex < 0 ||
    newIndex >= upNext.length
  ) return;

  [upNext[index], upNext[newIndex]] =
    [upNext[newIndex], upNext[index]];

  renderUpNext();
}

function openImport() {
  $('fileInput').click();
}

function searchTracks(q) {
  const query = q.trim().toLowerCase();
  if (!query) return;

  const matches = tracks.filter(t =>
    [t.title, t.artist, t.album].join(' ')
      .toLowerCase().includes(query)
  );

  $('libraryTracks').innerHTML = matches.length
    ? matches.map(trackRow).join('')
    : `<div class="empty-state">
        <div class="empty-icon">⌕</div>
        <div><strong>No matches found</strong>
        <p>Try another song, artist or album.</p></div>
      </div>`;

  showView('library');
}


// PLAYLISTS

async function createPlaylist() {
  const name = prompt('Give your playlist a name');
  if (!name || !name.trim()) return;

  const playlist = {
    id: uid(),
    name: name.trim(),
    trackIds: [],
    createdAt: Date.now()
  };

  try {
    await cloudRequest('/api/playlists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(playlist)
    });

    await put('playlists', playlist);
    await loadData();
    toast('Playlist created and synced');

  } catch (error) {
    await put('playlists', playlist);
    await loadData();
    toast('Playlist saved locally. Cloud sync failed: ' + error.message);
  }
}


async function openPlaylist(id) {
  const p = playlists.find(x => x.id === id);
  if (!p) return;

  const items = p.trackIds.map(id =>
    tracks.find(t => t.id === id)
  ).filter(Boolean);

  $('playlistGrid').innerHTML = `
    <div style="grid-column:1/-1">
      <div class="toolbar">
        <button class="text-btn" id="backPlaylists">← All playlists</button>
        <button class="text-btn" id="addToPlaylist">+ Add songs</button>
      </div>
      
<div style="display:flex;align-items:center;gap:16px;margin:15px 0">
  <div class="playlist-art" style="width:110px;flex-shrink:0;margin:0">
    ${p.artworkUrl
      ? `<img src="${esc(p.artworkUrl)}" alt="Playlist cover">`
      : '♫'}
  </div>

  <div>
    <h2 style="font:700 25px 'Space Grotesk';margin:0 0 10px">
      ${esc(p.name)}
    </h2>
    <button class="text-btn" id="changePlaylistArtwork">
      Change picture
    </button>
  </div>
</div>
$('backPlaylists').onclick = () => render();
$('changePlaylistArtwork').onclick = () =>
  changePlaylistArtwork(p);

      <div class="track-list">
        ${items.length
          ? items.map(trackRow).join('')
          : '<div class="empty-state"><div class="empty-icon">♫</div><div><strong>This playlist is empty</strong><p>Add songs from your library.</p></div></div>'}
      </div>
      <button class="danger-btn" id="deletePlaylist" style="margin-top:18px">
        Delete playlist
      </button>
    </div>`;

  $('backPlaylists').onclick = () => render();

  $('addToPlaylist').onclick = async () => {
    const available = tracks.filter(
      t => !p.trackIds.includes(t.id)
    );

    if (!available.length) {
      toast('All your tracks are already in this playlist');
      return;
    }

    const choice = prompt(
      'Enter the number of the track to add:\n' +
      available.map((t, i) => `${i + 1}. ${t.title}`).join('\n')
    );

    const n = Number(choice) - 1;

    
if (available[n]) {
  const updatedPlaylist = {
    ...p,
    trackIds: [...p.trackIds, available[n].id]
  };

  try {
    await cloudRequest('/api/playlists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updatedPlaylist)
    });

    await put('playlists', updatedPlaylist);
    await loadData();
    openPlaylist(id);

    toast('Song added and synced');
  } catch (error) {
    toast('Could not sync playlist: ' + error.message);
  }
}

  };

  
$('deletePlaylist').onclick = async () => {
  if (confirm(`Delete playlist “${p.name}”?`)) {
    try {
      await cloudRequest(
        '/api/playlists/' + encodeURIComponent(id),
        { method: 'DELETE' }
      );

      await del('playlists', id);
      await loadData();

      toast('Playlist deleted from all devices');
    } catch (error) {
      toast('Could not delete playlist: ' + error.message);
    }
  }
};

}

// EDIT SONG DETAILS
async function editTrackDetails(t) {
  const title = prompt('Song title:', t.title || '');
  if (title === null) return;

  const artist = prompt('Artist:', t.artist || '');
  if (artist === null) return;

  const album = prompt('Album:', t.album || '');
  if (album === null) return;

  const genre = prompt('Genre:', t.genre || '');
  if (genre === null) return;

  const year = prompt('Year:', t.year || '');
  if (year === null) return;

  const details = {
    title: title.trim(),
    artist: artist.trim(),
    album: album.trim(),
    genre: genre.trim(),
    year: year.trim()
  };

  if (!details.title) {
    toast('Song title cannot be empty');
    return;
  }

  try {
    if (t.source === 'cloud') {
      // Save metadata on the Cloudflare Worker so it is shared across devices.
      await cloudRequest('/api/tracks/' + encodeURIComponent(t.cloudId), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(details)
      });

      toast('Cloud song details updated');
      await refreshCloud();
    } else {
      // Save metadata in this browser for locally imported/downloaded songs.
      const updated = { ...t, ...details };
      await put('tracks', updated);

      if (currentTrack && currentTrack.id === t.id) {
        Object.assign(currentTrack, details);
      }

      await loadData();
      toast('Song details updated');
    }
  } catch (e) {
    toast('Could not update song: ' + e.message);
  }
}


// SONG COVER ARTWORK
function imageFileToSquareJpeg(file) {
  
async function changePlaylistArtwork(playlist) {
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = 'image/*';

  picker.onchange = async () => {
    const file = picker.files && picker.files[0];
    if (!file) return;

    try {
      toast('Preparing playlist picture…');

      const imageBlob = await imageFileToSquareJpeg(file);
      const form = new FormData();

      form.append('file', imageBlob, 'playlist-cover.jpg');

      await cloudRequest(
        '/api/playlists/' +
        encodeURIComponent(playlist.id) +
        '/artwork',
        {
          method: 'POST',
          body: form
        }
      );

      await loadData();
      openPlaylist(playlist.id);

      toast('Playlist picture updated!');
    } catch (error) {
      toast('Could not update playlist picture: ' + error.message);
    }
  };

  picker.click();
}

  return new Promise((resolve, reject) => {
    if (!file || !file.type.startsWith('image/')) {
      reject(new Error('Please choose an image file.'));
      return;
    }
    if (file.size > 12 * 1024 * 1024) {
      reject(new Error('Please choose an image smaller than 12 MB.'));
      return;
    }

    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        const size = 600;
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const side = Math.min(img.naturalWidth, img.naturalHeight);
        const sx = (img.naturalWidth - side) / 2;
        const sy = (img.naturalHeight - side) / 2;


        ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
        canvas.toBlob(blob => {
          URL.revokeObjectURL(objectUrl);
          if (blob) resolve(blob);
          else reject(new Error('Could not prepare this image.'));
        }, 'image/jpeg', 0.88);
      } catch (error) {
        URL.revokeObjectURL(objectUrl);
        reject(error);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('This image could not be opened.'));
    };
    img.src = objectUrl;
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read the image.'));
    reader.readAsDataURL(blob);
  });
}

async function changeTrackArtwork(t) {
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.accept = 'image/*';
  picker.onchange = async () => {
    const file = picker.files && picker.files[0];
    if (!file) return;

    try {
      toast('Preparing cover picture…');
      const imageBlob = await imageFileToSquareJpeg(file);

      if (t.source === 'cloud') {
        const form = new FormData();
        form.append('file', imageBlob, 'cover.jpg');
        await cloudRequest('/api/tracks/' + encodeURIComponent(t.cloudId) + '/artwork', {
          method: 'POST',
          body: form
        });
        toast('Cloud cover picture updated');
        await loadData();
        if (currentTrack && currentTrack.id === t.id) {
          const refreshedTrack = tracks.find(x => x.id === t.id);
          if (refreshedTrack) currentTrack = refreshedTrack;
          updatePlayerUI();
        }
      } else {
        const updated = { ...t, artwork: await blobToDataUrl(imageBlob) };
        await put('tracks', updated);
        if (currentTrack && currentTrack.id === t.id) {
          currentTrack.artwork = updated.artwork;
          updatePlayerUI();
        }
        await loadData();
        toast('Song cover picture updated on this device');
      }
    } catch (error) {
      toast('Could not update cover: ' + error.message);
    }
  };
  picker.click();
}

async function removeTrackArtwork(t) {
  if (!confirm('Remove this song cover picture?')) return;

  try {
    if (t.source === 'cloud') {
      await cloudRequest('/api/tracks/' + encodeURIComponent(t.cloudId) + '/artwork', {
        method: 'DELETE'
      });
    } else {
      const updated = { ...t, artwork: null };
      await put('tracks', updated);
    }

    if (currentTrack && currentTrack.id === t.id) {
      currentTrack.artwork = null;
      updatePlayerUI();
    }
    await loadData();
    toast('Cover picture removed');
  } catch (error) {
    toast('Could not remove cover: ' + error.message);
  }
}


// DELETE A TRACK FROM THE LOCAL OR CLOUD LIBRARY
async function deleteTrackFromLibrary(t) {
  const confirmed = confirm(
    `Permanently delete "${t.title}" from your library?${
      t.source === 'cloud' ? '\n\nThis will also delete the music file from cloud storage.' : ''
    }`
  );

  if (!confirmed) return;

  try {
    if (t.source === 'cloud') {
      await cloudRequest(
        '/api/tracks/' + encodeURIComponent(t.cloudId),
        { method: 'DELETE' }
      );
    } else {
      await del('tracks', t.id);
    }

    if (currentTrack?.id === t.id) {
      audio.pause();
      currentTrack = null;
      if (currentUrl) {
        URL.revokeObjectURL(currentUrl);
        currentUrl = null;
      }
      audio.removeAttribute('src');
      audio.load();
      $('miniPlayer').classList.add('hidden');
      $('playerOverlay').classList.add('hidden');
    }

    await loadData();
    toast('Track deleted successfully');
  } catch (error) {
    toast('Could not delete track: ' + error.message);
  }
}


// CLOUD LOGIN
async function cloudLogin() {
  const password = $('cloudPassword').value;

  if (!password) {
    toast('Enter your cloud password first');
    return;
  }

  try {
    $('cloudStatus').textContent = 'Signing in…';

    await cloudRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });

    $('cloudPassword').value = '';
    $('cloudStatus').textContent =
      'Login successful. Checking your cloud library…';

    await testCloud();
    await refreshCloud();

  } catch (e) {
    $('cloudStatus').textContent = `Login failed: ${e.message}`;
    toast(e.message);
  }
}

async function cloudLogout() {
  try {
    await cloudRequest('/api/auth/logout', { method: 'POST' });

    cloudTracks = [];
    $('cloudStatus').textContent =
      'You have been logged out of your cloud library.';
    $('cloudTracks').innerHTML = '';

    await loadData();
    toast('Logged out');

  } catch (e) {
    $('cloudStatus').textContent = `Logout failed: ${e.message}`;
    toast(e.message);
  }
}

async function testCloud() {
  try {
    const r = await cloudRequest('/api/tracks');
    const data = await r.json();

    $('cloudStatus').textContent =
      `Connected · ${data.tracks?.length ?? 0} cloud tracks found.`;

    toast('Cloud connection successful');

  } catch (e) {
    $('cloudStatus').textContent = `Connection failed: ${e.message}`;
    toast('Could not connect to cloud storage');
  }
}


// REFRESH CLOUD AND UPDATE MAIN LIBRARY
async function refreshCloud() {
  try {
    const r = await cloudRequest('/api/tracks');
    const data = await r.json();
    const cloud = data.tracks || [];

    await loadData();

    $('cloudTracks').innerHTML = cloud.length
      ? cloud.map((t, i) => `
        <div class="cloud-row">
          <div class="cover ${coverClass(i)}">♫</div>
          <div class="track-meta">
            <strong>${esc(t.title || t.name || 'Untitled')}</strong>
            <span>${esc(t.artist || 'Unknown artist')}</span>
          </div>
          <button data-cloud-play="${esc(t.id)}">Play</button>
          <button data-cloud-download="${esc(t.id)}">Save</button>
        </div>`).join('')
      : '<p class="helper-text">Your cloud library is empty. Upload music from this device to get started.</p>';

    $('cloudStatus').textContent =
      `Connected · ${cloud.length} cloud tracks found.`;

    toast(`${cloud.length} cloud tracks loaded`);

  } catch (e) {
    toast(e.message);
  }
}


// UPLOAD LOCAL MUSIC
async function uploadAll() {
  const uploadable = localTracks.filter(t => t.blob);

  if (!uploadable.length) {
    toast('Import music before uploading');
    return;
  }

  let count = 0;

  for (const t of uploadable) {
    try {
      const form = new FormData();
      form.append('file', t.blob,
        `${t.title}.${extensionFor(t.mime)}`);
      form.append('title', t.title);
      form.append('artist', t.artist || 'Unknown artist');
      form.append('album', t.album || '');

      await cloudRequest('/api/upload', {
        method: 'POST',
        body: form
      });

      count++;
      $('cloudStatus').textContent =
        `Uploading ${count} of ${uploadable.length}…`;

    } catch (e) {
      toast(`Upload stopped: ${e.message}`);
      break;
    }
  }

  $('cloudStatus').textContent =
    `Uploaded ${count} tracks to your cloud library.`;

  toast(`Uploaded ${count} tracks`);
  await refreshCloud();
}

function extensionFor(mime) {
  return ({
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/wav': 'wav',
    'audio/flac': 'flac',
    'audio/ogg': 'ogg',
    'audio/aac': 'aac'
  })[mime] || 'audio';
}


// PLAY CLOUD MUSIC
async function cloudPlay(id, preserveQueue = false) {
  try {
    const r = await cloudRequest(
      '/api/media/' + encodeURIComponent(id)
    );

    const blob = await r.blob();
    const cloudId = String(id);
    const cloudTrack = cloudTracks.find(
      x => x.cloudId === cloudId
    );

    const t = {
      id: 'cloud-' + cloudId,
      cloudId,
      title: cloudTrack?.title || id,
      artist: cloudTrack?.artist || 'PeppinaMusic Cloud',
      album: cloudTrack?.album || '',
      artwork: cloudTrack?.artwork || null,
      liked: cloudTrack?.liked || false,
      duration: cloudTrack?.duration || 0,
      blob,
      mime: blob.type,
      source: 'cloud'
    };

    currentTrack = t;
    playTrack(t.id, [t], preserveQueue);

  } catch (e) {
    toast(e.message);
  }
}


// SAVE CLOUD MUSIC FOR OFFLINE PLAYBACK
async function cloudSave(id) {
  try {
    const r = await cloudRequest(
      '/api/media/' + encodeURIComponent(id)
    );

    const blob = await r.blob();
    const cloudId = String(id);
    const cloudTrack = cloudTracks.find(
      t => t.cloudId === cloudId
    );

    // Download the cover as well, so it remains available offline.
    let artwork = null;
    if (cloudTrack?.artwork) {
      try {
        const artworkResponse = await cloudRequest(cloudTrack.artwork);
        const artworkBlob = await artworkResponse.blob();
        artwork = await blobToDataUrl(artworkBlob);
      } catch (artworkError) {
        console.warn('Could not save cloud artwork for offline use:', artworkError);
        // Keep the music download successful even if the cover cannot be fetched.
        artwork = cloudTrack.artwork;
      }
    }

        await put('tracks', {
      id: uid(),
      cloudId,
      title: cloudTrack?.title ||
        id.replace(/\.[^.]+$/, ''),
      artist: cloudTrack?.artist || 'Unknown artist',
      album: cloudTrack?.album || '',
      artwork,
      duration: cloudTrack?.duration || 0,
      mime: blob.type || 'audio/mpeg',
      size: blob.size,
      blob,
      liked: false,
      addedAt: Date.now(),
      source: 'local'
    });

    await loadData();
    toast('Saved for offline playback');

  } catch (e) {
    toast(e.message);
  }
}


// EVENT BINDINGS
function bind() {
  document.querySelectorAll('[data-view]').forEach(b =>
    b.addEventListener('click', () => showView(b.dataset.view))
  );

  $('settingsBtn').onclick = () => showView('settings');

  $('heroImport').onclick = $('libraryImport').onclick = openImport;

  $('fileInput').onchange = e => {
    importFiles(e.target.files);
    e.target.value = '';
  };

  $('searchToggle').onclick = () => {
    $('searchPanel').classList.toggle('hidden');

    if (!$('searchPanel').classList.contains('hidden'))
      $('searchInput').focus();
  };

  $('searchInput').onkeydown = e => {
    if (e.key === 'Enter') searchTracks(e.target.value);
  };

  $('createPlaylist').onclick = createPlaylist;

  $('playFavorites').onclick = () => {
    const liked = tracks.filter(t => t.liked);

    if (liked.length) playTrack(liked[0].id, liked);
    else toast('Like some songs first');
  };

  $('miniPlay').onclick = togglePlay;
  $('miniPrevious').onclick = () => {
  if (audio.currentTime > 3) {
    audio.currentTime = 0;
  } else {
    nextTrack(-1);
  }
};

$('miniNext').onclick = () => nextTrack(1);
  $('bigPlay').onclick = togglePlay;
  $('miniLike').onclick = $('playerLike').onclick = toggleLike;

  $('miniOpen').onclick = $('miniMeta').onclick = () =>
    $('playerOverlay').classList.remove('hidden');

  $('closePlayer').onclick = () =>
    $('playerOverlay').classList.add('hidden');
  
function showUpNext() {
  $('queuePanel').classList.remove('hidden');
  renderUpNext();
}

$('queueToggle').onclick = showUpNext;
$('queueBtn').onclick = showUpNext;

$('closeQueue').onclick = () => {
  $('queuePanel').classList.add('hidden');
};

$('addQueueTracks').onclick = () => {
  if (!tracks.length) {
    toast('Your library is empty');
    return;
  }

  const choice = prompt(
    'Choose a song to add to Up Next:\n\n' +
    tracks.map((t, i) =>
      `${i + 1}. ${t.title} - ${t.artist || 'Unknown artist'}`
    ).join('\n')
  );

  if (choice === null || !choice.trim()) return;

  const index = Number(choice) - 1;

  if (!Number.isInteger(index) || !tracks[index]) {
    toast('Invalid song number');
    return;
  }

  addToUpNext(tracks[index].id);
};


    // OPEN FULL-SCREEN LYRICS
  $('lyricsPanel').onclick = () => {
    if (!currentTrack) return;

    $('fullscreenLyricsTitle').textContent =
      currentTrack.title || 'Song title';

    $('fullscreenLyricsArtist').textContent =
      currentTrack.artist || 'Unknown artist';

    $('lyricsFullscreen').classList.remove('hidden');

    // Refresh the active line and its position.
    $('fullscreenLyricsContent')
      .querySelector('.active')
      ?.classList.remove('active');

    updateActiveLyric();
  };

  // CLOSE FULL-SCREEN LYRICS
  $('closeLyricsFullscreen').onclick = () => {
    $('lyricsFullscreen').classList.add('hidden');
  };

  $('nextBtn').onclick = () => nextTrack(1);

  $('previousBtn').onclick = () => {
    if (audio.currentTime > 3) audio.currentTime = 0;
    else nextTrack(-1);
  };

  $('shuffleBtn').onclick = () => {
    shuffle = !shuffle;
    $('shuffleBtn').classList.toggle('selected', shuffle);
    toast(shuffle ? 'Shuffle on' : 'Shuffle off');
  };

  $('repeatBtn').onclick = () => {
    repeat = !repeat;
    $('repeatBtn').classList.toggle('selected', repeat);
    audio.loop = repeat;
    toast(repeat ? 'Repeat on' : 'Repeat off');
  };

  $('seek').oninput = e => {
    if (audio.duration)
      audio.currentTime = (e.target.value / 1000) * audio.duration;
  };

  audio.ontimeupdate = () => {
      updateListeningTime();

    
    if (audio.duration) {
      $('seek').value = audio.currentTime / audio.duration * 1000;
      $('currentTime').textContent = fmt(audio.currentTime);
      $('duration').textContent = fmt(audio.duration);
      $('miniProgress').style.width =
        (audio.currentTime / audio.duration * 100) + '%';
    }
    
  updateActiveLyric();
  };

audio.onplay = () => {
  startListeningSession();
  updatePlayerUI();
};

audio.onpause = () => {
  updateListeningTime();
  finishListeningSession();
  updatePlayerUI();
};

audio.onended = () => {
  updateListeningTime();
  finishListeningSession();

  if (!repeat) nextTrack(1);
};


  
  document.body.addEventListener('click', e => {
    const queueAction = e.target.closest('[data-queue-action]');

if (queueAction) {
  const index = Number(queueAction.dataset.queueIndex);
  const action = queueAction.dataset.queueAction;

  if (action === 'remove') {
    upNext.splice(index, 1);
    renderUpNext();
  } else if (action === 'up') {
    moveQueueItem(index, -1);
  } else if (action === 'down') {
    moveQueueItem(index, 1);
  }

  return;
}
    const play = e.target.closest('[data-play]');

    if (play) {
      playTrack(play.dataset.play);
      return;
    }

    const more = e.target.closest('[data-more]');

    if (more) {
      const t = tracks.find(x => x.id === more.dataset.more);
      if (!t) return;

      const action = prompt(
        `Options for ${t.title}:\n` +
        '1. Edit song details\n' +
        `2. ${t.liked ? 'Unlike' : 'Like'} song\n` +
        '3. Add to playlist\n' +
        '4. Remove from library\n' +
        '5. Change cover picture\n' +
        '6. Remove cover picture'
      );

      if (action === '1') {
        editTrackDetails(t);

      } else if (action === '2') {
        t.liked = !t.liked;

        if (t.source === 'cloud') {
          toggleCloudLike(t);
        } else {
          put('tracks', t).then(loadData);
        }

      } else if (action === '3') {
        if (!playlists.length) {
          toast('Create a playlist first');
          return;
        }

        const p = prompt(
          'Enter playlist number:\n' +
          playlists.map((p, i) => `${i + 1}. ${p.name}`).join('\n')
        );

        const pl = playlists[Number(p) - 1];

        if (pl && !pl.trackIds.includes(t.id)) {
  const updatedPlaylist = {
    ...pl,
    trackIds: [...pl.trackIds, t.id]
  };

  cloudRequest('/api/playlists', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(updatedPlaylist)
  })
    .then(() => put('playlists', updatedPlaylist))
    .then(loadData)
    .catch(error => {
      toast('Could not sync playlist: ' + error.message);
    });
}

      } else if (action === '5') {
        changeTrackArtwork(t);

      } else if (action === '6') {
        removeTrackArtwork(t);

      } else if (action === '4') {
        deleteTrackFromLibrary(t);
      }

      return;
    }

    const pl = e.target.closest('[data-open-playlist]');
    if (pl) {
      openPlaylist(pl.dataset.openPlaylist);
      return;
    }

    const cp = e.target.closest('[data-cloud-play]');
    if (cp) {
      cloudPlay(cp.dataset.cloudPlay);
      return;
    }

    const cs = e.target.closest('[data-cloud-download]');
    if (cs) cloudSave(cs.dataset.cloudDownload);
  });

  $('saveCloud').onclick = () => {
    cloudUrl = $('cloudUrl').value.trim().replace(/\/$/, '');
    localStorage.setItem('pm-cloud-url', cloudUrl);

    $('cloudStatus').textContent = cloudUrl
      ? 'Cloud connection saved. Test the connection to continue.'
      : 'Cloud connection removed.';

    toast('Cloud settings saved');
  };

  $('testCloud').onclick = testCloud;
  $('cloudLogin').onclick = cloudLogin;
  $('cloudLogout').onclick = cloudLogout;
  $('refreshCloud').onclick = refreshCloud;
  $('uploadAll').onclick = uploadAll;

  $('clearLocal').onclick = async () => {
    if (!confirm(
      'Remove all locally stored music from this browser? Cloud files will not be deleted.'
    )) return;

    const tx = db.transaction('tracks', 'readwrite');
    tx.objectStore('tracks').clear();

    tx.oncomplete = async () => {
      audio.pause();
      currentTrack = null;
      $('miniPlayer').classList.add('hidden');
      await loadData();
      toast('Local music cleared');
    };
  };
}


// SAVE LIKED STATUS FOR CLOUD TRACKS
async function toggleCloudLike(t) {
  await put('tracks', {
    id: 'cloud-saved-' + t.cloudId,
    cloudId: t.cloudId,
    title: t.title,
    artist: t.artist,
    liked: t.liked,
    source: 'cloud-saved',
    addedAt: Date.now()
  });

  await loadData();
}


// START APPLICATION
(async () => {
  try {
    db = await openDB();

    await loadData();
    bind();

    if (cloudUrl) $('cloudUrl').value = cloudUrl;

    if ('serviceWorker' in navigator &&
        location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

  } catch (e) {
    console.error(e);
    toast('Could not initialise music library');
  }
})();

