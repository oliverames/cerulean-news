function proxyUrl() {
  return (process.env.FETCH_PROXY_URL || "").trim();
}

function proxyToken() {
  return (process.env.FETCH_PROXY_TOKEN || "").trim();
}

function proxyHosts() {
  return (process.env.FETCH_PROXY_HOSTS || "news.google.com")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
}

export function shouldProxy(url) {
  if (!proxyUrl()) {
    return false;
  }
  let hostname = "";
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return proxyHosts().some(
    (host) => hostname === host || hostname.endsWith(`.${host}`),
  );
}

export function proxiedRequest(url, headers) {
  if (!shouldProxy(url)) {
    return { url, headers, proxied: false };
  }
  const target = `${proxyUrl()}?url=${encodeURIComponent(url)}`;
  const proxiedHeaders = { ...headers };
  const token = proxyToken();
  if (token) {
    proxiedHeaders.authorization = `Bearer ${token}`;
  }
  return { url: target, headers: proxiedHeaders, proxied: true };
}

export function finalUrlFrom(response, requestedUrl, proxied) {
  if (proxied) {
    return response?.headers?.get?.("x-final-url") || requestedUrl;
  }
  return response?.url || requestedUrl;
}

export async function decodeViaRelay(sourceUrl) {
  const base = proxyUrl();
  if (!base) {
    return { status: false, message: "No relay configured" };
  }
  const endpoint = new URL(base);
  endpoint.pathname = "/decode";
  endpoint.searchParams.set("url", sourceUrl);
  const headers = {};
  const token = proxyToken();
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  try {
    const response = await fetch(endpoint.toString(), {
      headers,
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      return { status: false, message: `Relay returned ${response.status}` };
    }
    return await response.json();
  } catch (error) {
    return { status: false, message: error.message };
  }
}
