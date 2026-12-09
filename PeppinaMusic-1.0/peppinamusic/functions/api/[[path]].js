
const WORKER_URL = "https://peppinamusic-api.eman-lee-bartolo1406.workers.dev";

export async function onRequest(context) {
  const incoming = context.request;
  const incomingUrl = new URL(incoming.url);

  // Forward the same API path to the Cloudflare Worker.
  const targetUrl =
    WORKER_URL + incomingUrl.pathname + incomingUrl.search;

  const headers = new Headers(incoming.headers);

  // The Worker expects requests from the PeppinaMusic website.
  headers.set("Origin", "https://peppinamusic.pages.dev");

  // Let fetch set the correct destination host.
  headers.delete("Host");

  const response = await fetch(targetUrl, {
    method: incoming.method,
    headers,
    body: ["GET", "HEAD"].includes(incoming.method)
      ? undefined
      : incoming.body,
    redirect: "manual"
  });

  // Preserve response headers, including the login session cookie.
  const responseHeaders = new Headers(response.headers);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders
  });
}
