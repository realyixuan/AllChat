export class ApiError extends Error {
  constructor(message, status = 0, payload = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }
}

export async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    throw new ApiError(`Network error: ${error.message}`, 0);
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/api/auth/')) {
      // The session expired or was never created: send the user to sign in.
      location.replace('/login.html');
    }
    const message = data?.error?.message || data?.message || `Request failed (${res.status})`;
    throw new ApiError(message, res.status, data);
  }
  return data;
}

/**
 * Resilient WebSocket client: reconnects with backoff, re-sends `hello`, and
 * replays messages queued while the socket was down.
 */
export function openSocket({ onEvent, onStatus }) {
  let socket = null;
  let userId = null;
  let closed = false;
  let retry = 0;
  let queue = [];
  let timer = null;

  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

  function flush() {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (userId) socket.send(JSON.stringify({ type: 'hello', userId }));
    for (const item of queue) socket.send(JSON.stringify(item));
    queue = [];
  }

  function connect() {
    if (closed) return;
    socket = new WebSocket(url);
    socket.addEventListener('open', () => {
      retry = 0;
      onStatus?.({ connected: true });
      flush();
    });
    socket.addEventListener('message', (event) => {
      let payload = null;
      try {
        payload = JSON.parse(event.data);
      } catch {
        return;
      }
      onEvent?.(payload);
    });
    socket.addEventListener('close', () => {
      onStatus?.({ connected: false });
      if (closed) return;
      const delay = Math.min(8000, 500 * 2 ** retry++);
      timer = setTimeout(connect, delay);
    });
    socket.addEventListener('error', () => {
      try {
        socket.close();
      } catch {
        /* noop */
      }
    });
  }

  connect();

  return {
    setUser(id) {
      if (id === userId) return;
      userId = id;
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'hello', userId }));
    },
    send(event) {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
      else queue.push(event);
    },
    close() {
      closed = true;
      clearTimeout(timer);
      socket?.close();
    },
  };
}
