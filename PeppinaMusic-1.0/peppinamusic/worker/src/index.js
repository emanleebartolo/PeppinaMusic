const APP_ORIGIN = "https://peppinamusic.pages.dev";
const SESSION_COOKIE = "pm_session";
const SESSION_SECONDS = 7 * 24 * 60 * 60;
const MAX_UPLOAD = 100 * 1024 * 1024;

function corsHeaders(request) {
  const origin = request.headers.get("Origin");
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Range",
    "Access-Control-Expose-Headers":
      "Content-Length, Content-Range, Accept-Ranges",
    "Access-Control-Allow-Credentials": "true",
    "Vary": "Origin"
  };

  if (origin === APP_ORIGIN) {
    headers["Access-Control-Allow-Origin"] = APP_ORIGIN;
  }

  return headers;
}

function json(data, status = 200, request) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(request),
      "Content-Type": "application/json"
    }
  });
}

function safeName(value) {
  return String(value || "track")
    .replace(/[^a-zA-Z0-9._ -]/g, "")
    .slice(0, 100) || "track";
}

function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decode64url(value) {
  const normal = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normal + "=".repeat((4 - normal.length % 4) % 4);
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
}

async function sign(value, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  return new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(value)
    )
  );
}

async function createSession(secret) {
  const payload = base64url(
    new TextEncoder().encode(
      JSON.stringify({
        sub: "owner",
        exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS
      })
    )
  );

  return payload + "." + base64url(await sign(payload, secret));
}

async function validSession(request, secret) {
  if (!secret) return false;

  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(/(?:^|;\s*)pm_session=([^;]+)/);
  if (!match) return false;

  try {
    const [payload, signature] = match[1].split(".");
    if (!payload || !signature) return false;

    const expected = await sign(payload, secret);
    const supplied = decode64url(signature);

    if (expected.length !== supplied.length) return false;

    let difference = 0;
    for (let i = 0; i < expected.length; i++) {
      difference |= expected[i] ^ supplied[i];
    }
    if (difference !== 0) return false;

    const data = JSON.parse(
      new TextDecoder().decode(decode64url(payload))
    );

    return data.sub === "owner" &&
      data.exp > Math.floor(Date.now() / 1000);
  } catch {
    return false;
  }
}

async function passwordMatches(input, expected) {
  if (!expected || typeof input !== "string") return false;

  const a = new TextEncoder().encode(input);
  const b = new TextEncoder().encode(expected);

  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);

  for (let i = 0; i < length; i++) {
    difference |= (a[i] || 0) ^ (b[i] || 0);
  }

  return difference === 0;
}

function cookie(value, maxAge) {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=None; Max-Age=${maxAge}`;
}

async function getMedia(request, env, key) {
  const object = await env.MUSIC_BUCKET.get(key);

  if (!object) {
    return json({ error: "Track not found" }, 404, request);
  }

  const headers = new Headers(corsHeaders(request));
  object.writeHttpMetadata(headers);

  headers.set("ETag", object.httpEtag);
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", "private, no-store");

  const range = request.headers.get("Range");

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);

    if (!match || (!match[1] && !match[2])) {
      return new Response(null, {
        status: 416,
        headers: {
          ...Object.fromEntries(headers),
          "Content-Range": `bytes */${object.size}`
        }
      });
    }

    let start;
    let end;

    if (!match[1]) {
      const suffix = Number(match[2]);
      start = Math.max(0, object.size - suffix);
      end = object.size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Number(match[2]) : object.size - 1;
    }

    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start >= object.size ||
      end < start
    ) {
      return new Response(null, {
        status: 416,
        headers: {
          ...Object.fromEntries(headers),
          "Content-Range": `bytes */${object.size}`
        }
      });
    }

    end = Math.min(end, object.size - 1);

    const length = end - start + 1;
    const ranged = await env.MUSIC_BUCKET.get(key, {
      range: { offset: start, length }
    });

    headers.set("Content-Range",
      `bytes ${start}-${end}/${object.size}`);
    headers.set("Content-Length", String(length));

    return new Response(ranged.body, {
      status: 206,
      headers
    });
  }

  headers.set("Content-Length", String(object.size));

  return new Response(object.body, {
    status: 200,
    headers
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const headers = corsHeaders(request);

    try {
      if (
        request.headers.get("Origin") &&
        request.headers.get("Origin") !== APP_ORIGIN
      ) {
        return new Response("Forbidden origin", { status: 403 });
      }

      if (method === "OPTIONS") {
        return new Response(null, { status: 204, headers });
      }

      if (!env.DB || !env.MUSIC_BUCKET) {
        return json({ error: "Backend configuration missing" }, 500, request);
      }

      // PRIVATE LOGIN
      if (path === "/api/auth/login" && method === "POST") {
        if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET) {
          return json({ error: "Authentication is not configured" }, 500, request);
        }

        const body = await request.json();

        if (!await passwordMatches(body.password, env.ADMIN_PASSWORD)) {
          return json({ error: "Incorrect password" }, 401, request);
        }

        const token = await createSession(env.SESSION_SECRET);

        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            ...headers,
            "Content-Type": "application/json",
            "Set-Cookie": cookie(token, SESSION_SECONDS)
          }
        });
      }

      if (path === "/api/auth/session" && method === "GET") {
        const authenticated = await validSession(
          request,
          env.SESSION_SECRET
        );

        return json({ authenticated }, 200, request);
      }

      if (path === "/api/auth/logout" && method === "POST") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            ...headers,
            "Content-Type": "application/json",
            "Set-Cookie": cookie("", 0)
          }
        });
      }

      // ALL OTHER API ROUTES REQUIRE LOGIN.
      if (!await validSession(request, env.SESSION_SECRET)) {
        return json({ error: "Authentication required" }, 401, request);
      }

      
      // =========================================
      // CLOUD-SYNCHRONISED FAVOURITES
      // =========================================

      if (path === "/api/favorites" && method === "GET") {
        const result = await env.DB.prepare(`
          SELECT track_id FROM library_favorites
          ORDER BY created_at DESC
        `).all();

        return json({
          favorites: result.results.map(row => row.track_id)
        }, 200, request);
      }

      if (path === "/api/favorites" && method === "POST") {
        const body = await request.json();
        const trackId = String(body.trackId || "");

        if (!trackId) {
          return json({ error: "Track ID is required" }, 400, request);
        }

        const track = await env.DB.prepare(
          "SELECT id FROM tracks WHERE id = ?"
        ).bind(trackId).first();

        if (!track) {
          return json({ error: "Cloud track not found" }, 404, request);
        }

        await env.DB.prepare(`
          INSERT INTO library_favorites (track_id, created_at)
          VALUES (?, ?)
          ON CONFLICT(track_id) DO NOTHING
        `).bind(trackId, Date.now()).run();

        return json({ ok: true }, 200, request);
      }

      const favoriteMatch = path.match(
        /^\/api\/favorites\/([^/]+)$/
      );

      if (favoriteMatch && method === "DELETE") {
        const trackId = decodeURIComponent(favoriteMatch[1]);

        await env.DB.prepare(
          "DELETE FROM library_favorites WHERE track_id = ?"
        ).bind(trackId).run();

        return json({ ok: true }, 200, request);
      }


      // =========================================
      // CLOUD-SYNCHRONISED PLAYLISTS
      // =========================================

      if (path === "/api/playlists" && method === "GET") {
        const result = await env.DB.prepare(`
          SELECT id, name, track_ids, created_at, updated_at
          FROM library_playlists
          ORDER BY updated_at DESC
        `).all();

        const resultPlaylists = result.results.map(row => ({
          ...row,
          trackIds: JSON.parse(row.track_ids || "[]")
        }));

        return json({
          playlists: resultPlaylists
        }, 200, request);
      }

      if (path === "/api/playlists" && method === "POST") {
        const body = await request.json();

        const id = String(body.id || "");
        const name = String(body.name || "").trim();
        const trackIds = Array.isArray(body.trackIds)
          ? body.trackIds
          : [];

        if (!id || !name) {
          return json({
            error: "Playlist ID and name are required"
          }, 400, request);
        }

        if (
          trackIds.length > 500 ||
          !trackIds.every(trackId =>
            typeof trackId === "string" && trackId.length <= 512
          )
        ) {
          return json({
            error: "Invalid playlist track list"
          }, 400, request);
        }

        const now = Date.now();

        await env.DB.prepare(`
          INSERT INTO library_playlists
            (id, name, track_ids, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            track_ids = excluded.track_ids,
            updated_at = excluded.updated_at
        `).bind(
          id,
          name,
          JSON.stringify(trackIds),
          now,
          now
        ).run();

        return json({ ok: true }, 200, request);
      }

      const playlistMatch = path.match(
        /^\/api\/playlists\/([^/]+)$/
      );

      if (playlistMatch && method === "DELETE") {
        const id = decodeURIComponent(playlistMatch[1]);

        await env.DB.prepare(
          "DELETE FROM library_playlists WHERE id = ?"
        ).bind(id).run();

        return json({ ok: true }, 200, request);
      }


      // =========================================
      // LISTENING STATISTICS
      // =========================================

      // GET LISTENING STATISTICS
      if (path === "/api/stats" && method === "GET") {
        const totals = await env.DB.prepare(`
          SELECT
            COUNT(*) AS total_plays,
            COALESCE(SUM(seconds_listened), 0) AS total_seconds
          FROM listening_history
        `).first();

        const recent = await env.DB.prepare(`
          SELECT *
          FROM listening_history
          ORDER BY played_at DESC
          LIMIT 20
        `).all();

        const topTracks = await env.DB.prepare(`
          SELECT
            track_id,
            title,
            artist,
            COUNT(*) AS play_count,
            SUM(seconds_listened) AS total_seconds
          FROM listening_history
          GROUP BY track_id, title, artist
          ORDER BY play_count DESC, total_seconds DESC
          LIMIT 10
        `).all();

        const topArtists = await env.DB.prepare(`
          SELECT
            artist,
            COUNT(*) AS play_count,
            SUM(seconds_listened) AS total_seconds
          FROM listening_history
          GROUP BY artist
          ORDER BY play_count DESC, total_seconds DESC
          LIMIT 10
        `).all();

        return json({
          totalPlays: totals.total_plays,
          totalSeconds: totals.total_seconds,
          recent: recent.results,
          topTracks: topTracks.results,
          topArtists: topArtists.results
        }, 200, request);
      }

      // SAVE A LISTENING SESSION
      if (path === "/api/stats" && method === "POST") {
        const body = await request.json();

        const id = String(body.id || "");
        const trackId = String(body.trackId || "");
        const title = String(body.title || "").slice(0, 250);
        const artist = String(body.artist || "Unknown artist").slice(0, 250);
        const album = String(body.album || "").slice(0, 250);
        const source = body.source === "cloud" ? "cloud" : "local";
        const playedAt = Number(body.playedAt);
        const secondsListened = Math.floor(Number(body.secondsListened));

        if (
          !id ||
          !trackId ||
          !title ||
          !Number.isFinite(playedAt) ||
          !Number.isFinite(secondsListened) ||
          secondsListened < 0 ||
          secondsListened > 86400
        ) {
          return json({
            error: "Invalid listening record"
          }, 400, request);
        }

        await env.DB.prepare(`
          INSERT INTO listening_history (
            id,
            track_id,
            title,
            artist,
            album,
            source,
            played_at,
            seconds_listened
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).bind(
          id,
          trackId,
          title,
          artist,
          album,
          source,
          Math.floor(playedAt),
          secondsListened
        ).run();

        return json({ ok: true }, 200, request);
      }

      // GET MUSIC LIBRARY
      if (path === "/api/tracks" && method === "GET") {
        const result = await env.DB.prepare(`
          SELECT id, title, artist, album, genre, year,
                 duration, file_key, artwork_key, date_added
          FROM tracks
          ORDER BY date_added DESC
        `).all();

        const tracks = result.results.map(track => ({
          ...track,
          size: undefined,
          mediaUrl: `/api/media/${encodeURIComponent(track.file_key)}`,
          artworkUrl: track.artwork_key
            ? `/api/artwork/${encodeURIComponent(track.artwork_key)}`
            : null
        }));

        return json({ tracks }, 200, request);
      }

          // UPLOAD MUSIC
      if (path === "/api/upload" && method === "POST") {
        const form = await request.formData();
        const file = form.get("file");

        if (!file || typeof file === "string") {
          return json({ error: "Audio file is required" }, 400, request);
        }

        if (file.size > MAX_UPLOAD) {
          return json({
            error: "Maximum upload size is 100 MB per track"
          }, 413, request);
        }

        const key = `${crypto.randomUUID()}-${safeName(file.name)}`;

        const title = String(form.get("title") || file.name);
        const artist = String(form.get("artist") || "Unknown artist");
        const album = String(form.get("album") || "");
        const genre = String(form.get("genre") || "");

        const yearValue = form.get("year");
        const year = yearValue ? Number(yearValue) : null;

        const durationValue = form.get("duration");
        const duration = durationValue ? Number(durationValue) : null;

        await env.MUSIC_BUCKET.put(
          key,
          file.stream(),
          {
            httpMetadata: {
              contentType: file.type || "application/octet-stream"
            },
            customMetadata: { title, artist, album }
          }
        );

        try {
          await env.DB.prepare(`
            INSERT INTO tracks
              (id, title, artist, album, genre, year, duration, file_key)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            key, title, artist, album, genre, year, duration, key
          ).run();
        } catch (error) {
          await env.MUSIC_BUCKET.delete(key);
          throw error;
        }

        return json({ ok: true, id: key }, 201, request);
      }

      // EDIT SONG INFORMATION
      const editMatch = path.match(/^\/api\/tracks\/([^/]+)$/);

      if (editMatch && method === "PATCH") {
        const id = decodeURIComponent(editMatch[1]);
        const body = await request.json();

        const existing = await env.DB.prepare(
          "SELECT id FROM tracks WHERE id = ?"
        ).bind(id).first();

        if (!existing) {
          return json({ error: "Track not found" }, 404, request);
        }

        const fields = ["title", "artist", "album", "genre", "year"];
        const updates = [];
        const values = [];

        for (const field of fields) {
          if (Object.prototype.hasOwnProperty.call(body, field)) {
            updates.push(`${field} = ?`);
            values.push(
              field === "year"
                ? (body[field] === "" || body[field] === null
                    ? null : Number(body[field]))
                : String(body[field])
            );
          }
        }

        if (!updates.length) {
          return json({ error: "No editable fields supplied" }, 400, request);
        }

        values.push(id);

        await env.DB.prepare(`
          UPDATE tracks
          SET ${updates.join(", ")}
          WHERE id = ?
        `).bind(...values).run();

        return json({ ok: true }, 200, request);
      }

      // UPLOAD OR REMOVE A SONG COVER PICTURE
      const artworkMatch = path.match(/^\/api\/tracks\/([^/]+)\/artwork$/);

      if (artworkMatch && method === "POST") {
        const id = decodeURIComponent(artworkMatch[1]);
        const form = await request.formData();
        const file = form.get("file");

        if (
          !file ||
          typeof file === "string" ||
          !["image/jpeg", "image/png", "image/webp"].includes(file.type)
        ) {
          return json({ error: "A valid image file is required" }, 400, request);
        }

        if (file.size > 5 * 1024 * 1024) {
          return json({ error: "Cover pictures must be 5 MB or smaller" }, 413, request);
        }

        const existing = await env.DB.prepare(
          "SELECT id, artwork_key FROM tracks WHERE id = ?"
        ).bind(id).first();

        if (!existing) {
          return json({ error: "Track not found" }, 404, request);
        }

        const artworkKey = `artwork-${crypto.randomUUID()}.jpg`;

        await env.MUSIC_BUCKET.put(artworkKey, file.stream(), {
          httpMetadata: { contentType: file.type || "image/jpeg" }
        });

        try {
          await env.DB.prepare(
            "UPDATE tracks SET artwork_key = ? WHERE id = ?"
          ).bind(artworkKey, id).run();
        } catch (error) {
          await env.MUSIC_BUCKET.delete(artworkKey);
          throw error;
        }

        if (existing.artwork_key) {
          await env.MUSIC_BUCKET.delete(existing.artwork_key);
        }

        return json({ ok: true, artwork_key: artworkKey }, 200, request);
      }

      if (artworkMatch && method === "DELETE") {
        const id = decodeURIComponent(artworkMatch[1]);

        const existing = await env.DB.prepare(
          "SELECT id, artwork_key FROM tracks WHERE id = ?"
        ).bind(id).first();

        if (!existing) {
          return json({ error: "Track not found" }, 404, request);
        }

        await env.DB.prepare(
          "UPDATE tracks SET artwork_key = NULL WHERE id = ?"
        ).bind(id).run();

        if (existing.artwork_key) {
          await env.MUSIC_BUCKET.delete(existing.artwork_key);
        }

        return json({ ok: true }, 200, request);
      }

      // STREAM A SONG COVER PICTURE
      const artworkReadMatch = path.match(/^\/api\/artwork\/(.+)$/);

      if (artworkReadMatch && method === "GET") {
        const key = decodeURIComponent(artworkReadMatch[1]);
        const object = await env.MUSIC_BUCKET.get(key);

        if (!object) {
          return json({ error: "Artwork not found" }, 404, request);
        }

        const responseHeaders = new Headers(corsHeaders(request));
        object.writeHttpMetadata(responseHeaders);
        responseHeaders.set("Cache-Control", "private, max-age=3600");
        responseHeaders.set("Content-Length", String(object.size));

        return new Response(object.body, {
          status: 200,
          headers: responseHeaders
        });
      }


          // STREAM MUSIC
      const mediaMatch = path.match(/^\/api\/media\/(.+)$/);

      if (mediaMatch && method === "GET") {
        const key = decodeURIComponent(mediaMatch[1]);
        return await getMedia(request, env, key);
      }

      // DELETE MUSIC
      if (
        (mediaMatch && method === "DELETE") ||
        (editMatch && method === "DELETE")
      ) {
        const id = decodeURIComponent(
          (mediaMatch || editMatch)[1]
        );

        const track = await env.DB.prepare(
          "SELECT id, file_key FROM tracks WHERE id = ? OR file_key = ?"
        ).bind(id, id).first();

        if (!track) {
          return json({ error: "Track not found" }, 404, request);
        }

        await env.MUSIC_BUCKET.delete(track.file_key);

        await env.DB.prepare(
          "DELETE FROM tracks WHERE id = ?"
        ).bind(track.id).run();

        return json({ ok: true }, 200, request);
      }

      // TEMPORARY DIAGNOSTIC RESPONSE
      return json({
        error: "Not found",
        receivedPath: path,
        receivedMethod: method
      }, 404, request);

    } catch (error) {
      console.error("PeppinaMusic API error:", error);

      return json({
        error: "Internal server error"
      }, 500, request);
    }
  }
};
