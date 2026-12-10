```javascript
  if (audio.paused) audio.play().catch(() => {});
  else audio.pause();

  updatePlayerUI();
}

async function toggleLike() {
  if (!currentTrack) return;

  currentTrack.liked = !currentTrack.liked;

  if (currentTrack.source === 'cloud') {
    // Save the cloud song's like status locally.
    const saved = localTracks.find(
      t => t.source === 'cloud-saved' &&
        t.cloudId === currentTrack.cloudId
    );

    await put('tracks', {
      ...(saved || {}),
      id: 'cloud-saved-' + currentTrack.cloudId,
      cloudId: currentTrack.cloudId,
      title: currentTrack.title,
      artist: currentTrack.artist,
      liked: currentTrack.liked,
      source: 'cloud-saved',
      addedAt: Date.now()
    });
  } else {
    await put('tracks', currentTrack);
  }

  await loadData();
  updatePlayerUI();
}

function nextTrack(direction = 1) {
  if (!queue.length) return;

  let idx;

  if (shuffle) idx = Math.floor(Math.random() * queue.length);
  else idx = (queueIndex + direction + queue.length) % queue.length;

  playTrack(queue[idx], tracks);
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

  await put('playlists', {
    id: uid(),
    name: name.trim(),
    trackIds: [],
    createdAt: Date.now()
  });

  await loadData();
  toast('Playlist created');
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
      <h2 style="font:700 25px 'Space Grotesk';margin:8px 0 15px">
        ${esc(p.name)}
      </h2>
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
      p.trackIds.push(available[n].id);
      await put('playlists', p);
      await loadData();
      openPlaylist(id);
    }
  };

  $('deletePlaylist').onclick = async () => {
    if (confirm(`Delete playlist “${p.name}”?`)) {
      await del('playlists', id);
      await loadData();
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

```javascript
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
async function cloudPlay(id) {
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
      blob,
      mime: blob.type,
      source: 'cloud'
    };

    currentTrack = t;
    playTrack(t.id, [t]);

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

    await put('tracks', {
      id: uid(),
      title: cloudTrack?.title ||
        id.replace(/\.[^.]+$/, ''),
      artist: cloudTrack?.artist || 'Unknown artist',
      album: cloudTrack?.album || '',
      artwork: cloudTrack?.artwork || null,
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
  $('bigPlay').onclick = togglePlay;
  $('miniLike').onclick = $('playerLike').onclick = toggleLike;

  $('miniOpen').onclick = $('miniMeta').onclick = () =>
    $('playerOverlay').classList.remove('hidden');

  $('closePlayer').onclick = () =>
    $('playerOverlay').classList.add('hidden');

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
    if (audio.duration) {
      $('seek').value = audio.currentTime / audio.duration * 1000;
      $('currentTime').textContent = fmt(audio.currentTime);
      $('duration').textContent = fmt(audio.duration);
      $('miniProgress').style.width =
        (audio.currentTime / audio.duration * 100) + '%';
    }
  };

  audio.onplay = updatePlayerUI;
  audio.onpause = updatePlayerUI;
  audio.onended = () => {
    if (!repeat) nextTrack(1);
  };

  document.body.addEventListener('click', e => {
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
          pl.trackIds.push(t.id);
          put('playlists', pl).then(loadData);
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
