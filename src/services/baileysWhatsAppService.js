const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const pino = require('pino');
const { cleanEnvValue } = require('./cloudinaryService');

const AUTH_DIR = path.resolve(__dirname, '../../.baileys_auth');
const isServerlessRuntime = () => Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

const getRemoteBridgeConfig = () => {
  const url = cleanEnvValue(process.env.WHATSAPP_BRIDGE_URL).replace(/\/+$/, '');
  const secret = cleanEnvValue(process.env.WHATSAPP_BRIDGE_SECRET);
  return {
    enabled: Boolean(url),
    url,
    secret
  };
};

const callRemoteBridge = async (endpoint, { method = 'GET', body = null, timeoutMs = 25000 } = {}) => {
  const bridge = getRemoteBridgeConfig();
  if (!bridge.enabled) {
    throw new Error('Remote WhatsApp bridge URL is not configured.');
  }
  if (!bridge.secret) {
    const err = new Error('WHATSAPP_BRIDGE_SECRET is missing in Backend environment variables.');
    err.statusCode = 500;
    err.code = 'BRIDGE_SECRET_MISSING';
    throw err;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${bridge.url}${endpoint}`, {
      method,
      headers: {
        'x-bridge-secret': bridge.secret,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data?.message || `WhatsApp bridge responded with status ${res.status}`);
      err.statusCode = res.status;
      err.code = data?.code || 'REMOTE_BRIDGE_ERROR';
      throw err;
    }

    return data;
  } catch (err) {
    if (err.name === 'AbortError') {
      const timeoutErr = new Error('WhatsApp bridge timed out (Render instance may be waking up). Please retry in a few seconds.');
      timeoutErr.statusCode = 504;
      timeoutErr.code = 'REMOTE_BRIDGE_TIMEOUT';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
};

// Singleton state across module imports
if (!global.__smartsplitBaileysState) {
  global.__smartsplitBaileysState = {
    sock: null,
    status: 'disconnected', // 'disconnected' | 'connecting' | 'qr_ready' | 'connected' | 'error'
    qrDataUrl: null,
    connectedUser: null,
    lastError: null,
    connectPromise: null,
    reconnectTimer: null,
    manualDisconnect: false
  };
}

const state = global.__smartsplitBaileysState;

const hasSavedCredentials = () => {
  try {
    return fs.existsSync(path.join(AUTH_DIR, 'creds.json'));
  } catch {
    return false;
  }
};

const clearAuthFolder = () => {
  try {
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
  } catch (err) {
    console.error('Failed to clear Baileys auth directory:', err.message);
  }
};

const extractPhoneFromJid = (jid = '') => {
  const userPart = String(jid).split('@')[0] || '';
  const cleanDigits = userPart.split(':')[0].replace(/\D/g, '');
  return cleanDigits ? `+${cleanDigits}` : '';
};

const getLocalBaileysStatus = () => {
  const hasSaved = hasSavedCredentials();
  const shouldAutoConnect =
    !isServerlessRuntime() &&
    !state.manualDisconnect &&
    (state.status === 'disconnected' || state.status === 'error') &&
    !state.connectPromise &&
    !state.reconnectTimer &&
    hasSaved;

  if (shouldAutoConnect) {
    // Flip to connecting immediately so callers never flash a false "offline" warning
    state.status = 'connecting';
    connectBaileys({ waitForQrMs: 0 }).catch(() => {});
  }

  return {
    status: state.status,
    connected: state.status === 'connected',
    qrDataUrl: state.status === 'qr_ready' ? state.qrDataUrl : null,
    connectedUser: state.connectedUser,
    lastError: state.lastError,
    hasSavedSession: hasSaved,
    isServerless: isServerlessRuntime(),
    isRemoteBridge: false
  };
};

/**
 * Eagerly restore an already-linked WhatsApp session when the server boots
 * so the gateway is already online before the first user clicks WhatsApp.
 */
const initBaileysIfSaved = () => {
  const bridge = getRemoteBridgeConfig();
  if (bridge.enabled) {
    callRemoteBridge('/status', { method: 'GET', timeoutMs: 20000 }).catch(() => {});
    return;
  }

  if (isServerlessRuntime() || state.manualDisconnect || !hasSavedCredentials()) {
    return;
  }

  if (state.status === 'connected' || state.connectPromise) {
    return;
  }

  console.log('[Baileys] Saved WhatsApp session detected — auto-connecting...');
  connectBaileys({ waitForQrMs: 0 }).catch((err) => {
    console.warn('[Baileys] Startup auto-connect failed:', err.message);
  });
};

const isTransientBridgeError = (err) => {
  if (!err) return false;
  if (err.code === 'BRIDGE_SECRET_MISSING') return false;
  if (err.statusCode === 401 || err.statusCode === 403 || err.statusCode === 404) return false;
  if (err.code === 'REMOTE_BRIDGE_TIMEOUT' || err.name === 'AbortError') return true;
  if ([502, 503, 504, 429].includes(Number(err.statusCode))) return true;
  const msg = String(err.message || '').toLowerCase();
  return (
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('waking up') ||
    msg.includes('fetch failed') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('enotfound') ||
    msg.includes('network')
  );
};

const getBaileysStatus = async () => {
  const bridge = getRemoteBridgeConfig();
  if (bridge.enabled) {
    try {
      // Keep below Vercel serverless timeout (~10s on Hobby) so Vercel never returns a raw 504
      // while Render free-tier wakes from sleep.
      const remote = await callRemoteBridge('/status', { method: 'GET', timeoutMs: 7500 });
      return {
        status: remote.status || 'disconnected',
        connected: Boolean(remote.connected),
        qrDataUrl: remote.qrDataUrl || null,
        connectedUser: remote.connectedUser || null,
        lastError: remote.lastError || null,
        hasSavedSession: Boolean(remote.hasSavedSession),
        wakingUp: false,
        storageMode: remote.storageMode || 'remote',
        isServerless: false,
        isRemoteBridge: true
      };
    } catch (err) {
      if (isTransientBridgeError(err)) {
        // Render instance is almost certainly waking up from sleep; keep frontend polling cleanly
        return {
          status: 'connecting',
          connected: false,
          qrDataUrl: null,
          connectedUser: null,
          lastError: 'WhatsApp server is waking up. It will connect automatically in a few seconds.',
          hasSavedSession: true,
          wakingUp: true,
          isServerless: false,
          isRemoteBridge: true
        };
      }

      return {
        status: 'error',
        connected: false,
        qrDataUrl: null,
        connectedUser: null,
        lastError: err.message || 'Could not reach remote WhatsApp bridge.',
        hasSavedSession: false,
        wakingUp: false,
        isServerless: false,
        isRemoteBridge: true
      };
    }
  }

  return getLocalBaileysStatus();
};

const waitForQrOrOpen = (timeoutMs) => {
  if (timeoutMs <= 0) return Promise.resolve(getLocalBaileysStatus());
  if (state.status === 'qr_ready' || state.status === 'connected') {
    return Promise.resolve(getLocalBaileysStatus());
  }

  return new Promise((resolve) => {
    const startedAt = Date.now();
    const interval = setInterval(() => {
      if (
        state.status === 'qr_ready' ||
        state.status === 'connected' ||
        state.status === 'error' ||
        Date.now() - startedAt >= timeoutMs
      ) {
        clearInterval(interval);
        resolve(getLocalBaileysStatus());
      }
    }, 200);
  });
};

const connectBaileys = async ({ waitForQrMs = 6000 } = {}) => {
  const bridge = getRemoteBridgeConfig();
  if (bridge.enabled) {
    const remote = await callRemoteBridge('/connect', { method: 'POST', timeoutMs: 30000 });
    return {
      status: remote.status || 'connecting',
      connected: Boolean(remote.connected),
      qrDataUrl: remote.qrDataUrl || null,
      connectedUser: remote.connectedUser || null,
      lastError: remote.lastError || null,
      hasSavedSession: Boolean(remote.hasSavedSession),
      isServerless: false,
      isRemoteBridge: true
    };
  }

  if (isServerlessRuntime()) {
    const err = new Error(
      'Linked-Device WhatsApp (Baileys) requires a persistent Node.js server and cannot run inside Vercel serverless functions.'
    );
    err.statusCode = 501;
    err.code = 'BAILEYS_UNSUPPORTED_SERVERLESS';
    throw err;
  }

  if (state.status === 'connected' && state.sock) {
    return getBaileysStatus();
  }

  if (state.connectPromise) {
    await state.connectPromise;
    return waitForQrOrOpen(waitForQrMs);
  }

  state.manualDisconnect = false;
  state.lastError = null;
  state.status = 'connecting';

  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }

  state.connectPromise = (async () => {
    try {
      const baileys = await import('@whiskeysockets/baileys');
      const makeWASocket = baileys.makeWASocket || baileys.default;
      const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers } = baileys;

      fs.mkdirSync(AUTH_DIR, { recursive: true });
      const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

      let version;
      try {
        const latest = await fetchLatestBaileysVersion();
        version = latest?.version;
      } catch {
        version = undefined;
      }

      // Close previous socket cleanly if any
      if (state.sock) {
        try {
          state.sock.ev.removeAllListeners();
          state.sock.ws?.close?.();
        } catch {
          // ignore cleanup errors
        }
        state.sock = null;
      }

      const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: authState,
        logger: pino({ level: 'silent' }),
        browser: Browsers.ubuntu('SmartSplit'),
        printQRInTerminal: false,
        syncFullHistory: false,
        markOnlineOnConnect: false
      });

      state.sock = sock;

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            state.qrDataUrl = await QRCode.toDataURL(qr, {
              width: 280,
              margin: 2,
              color: { dark: '#0f172a', light: '#ffffff' }
            });
            state.status = 'qr_ready';
            state.lastError = null;
          } catch (qrErr) {
            state.lastError = qrErr.message;
          }
        }

        if (connection === 'open') {
          state.status = 'connected';
          state.qrDataUrl = null;
          state.lastError = null;
          state.connectedUser = sock.user
            ? {
                id: sock.user.id,
                name: sock.user.name || 'Linked WhatsApp',
                phone: extractPhoneFromJid(sock.user.id)
              }
            : { id: '', name: 'Linked WhatsApp', phone: '' };
          console.log(`[Baileys] Connected as ${state.connectedUser.phone || state.connectedUser.id}`);
        }

        if (connection === 'close') {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const loggedOut = statusCode === DisconnectReason.loggedOut || statusCode === 401;

          state.sock = null;
          state.connectedUser = null;
          state.qrDataUrl = null;

          if (state.manualDisconnect) {
            state.status = 'disconnected';
            return;
          }

          if (loggedOut) {
            clearAuthFolder();
            state.status = 'disconnected';
            state.lastError = 'WhatsApp device was logged out. Please scan QR code again.';
            return;
          }

          // Reconnect automatically on transient socket close or 515 restartRequired
          state.status = 'connecting';
          const delayMs = statusCode === DisconnectReason.restartRequired ? 500 : 2500;
          state.reconnectTimer = setTimeout(() => {
            connectBaileys({ waitForQrMs: 0 }).catch((err) => {
              state.status = 'error';
              state.lastError = err.message;
            });
          }, delayMs);
        }
      });
    } catch (err) {
      state.status = 'error';
      state.lastError = err.message || 'Failed to initialize WhatsApp Linked-Device bridge.';
      throw err;
    } finally {
      state.connectPromise = null;
    }
  })();

  await state.connectPromise;
  return waitForQrOrOpen(waitForQrMs);
};

const disconnectBaileys = async () => {
  const bridge = getRemoteBridgeConfig();
  if (bridge.enabled) {
    const remote = await callRemoteBridge('/disconnect', { method: 'POST', timeoutMs: 25000 });
    return {
      status: remote.status || 'disconnected',
      connected: Boolean(remote.connected),
      qrDataUrl: null,
      connectedUser: null,
      lastError: null,
      isServerless: false,
      isRemoteBridge: true
    };
  }

  state.manualDisconnect = true;
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }

  if (state.sock) {
    try {
      await state.sock.logout();
    } catch {
      try {
        state.sock.ws?.close?.();
      } catch {
        // ignore
      }
    }
    state.sock = null;
  }

  clearAuthFolder();
  state.status = 'disconnected';
  state.qrDataUrl = null;
  state.connectedUser = null;
  state.lastError = null;
  return getLocalBaileysStatus();
};

const sendImageViaBaileys = async ({ digits, buffer, mimeType = 'image/png', caption = '' }) => {
  const bridge = getRemoteBridgeConfig();
  if (bridge.enabled) {
    const dataUri = `data:${mimeType};base64,${buffer.toString('base64')}`;
    const remote = await callRemoteBridge('/send-image', {
      method: 'POST',
      timeoutMs: 30000,
      body: {
        digits,
        imageBase64: dataUri,
        mimeType,
        caption
      }
    });
    return {
      provider: 'baileys',
      messageId: remote.messageId || null,
      jid: remote.jid || `${digits}@s.whatsapp.net`
    };
  }

  if (isServerlessRuntime()) {
    const err = new Error(
      'Linked-Device WhatsApp (Baileys) cannot run on Vercel serverless. Use Meta/Twilio or host Backend on a persistent server.'
    );
    err.statusCode = 501;
    err.code = 'BAILEYS_UNSUPPORTED_SERVERLESS';
    throw err;
  }

  // If credentials exist on disk but socket isn't open yet, attempt quick connect
  if (state.status !== 'connected' && hasSavedCredentials()) {
    await connectBaileys({ waitForQrMs: 5000 });
  }

  if (state.status !== 'connected' || !state.sock) {
    const err = new Error('WhatsApp gateway is currently offline. Please ask a SmartSplit Administrator to link the WhatsApp device in Admin Panel.');
    err.statusCode = 409;
    err.code = 'BAILEYS_NOT_CONNECTED';
    throw err;
  }

  let targetJid = `${digits}@s.whatsapp.net`;
  try {
    const lookup = await state.sock.onWhatsApp(digits);
    if (Array.isArray(lookup) && lookup.length > 0) {
      if (!lookup[0].exists) {
        const err = new Error(`+${digits} is not registered on WhatsApp.`);
        err.statusCode = 400;
        err.code = 'NOT_ON_WHATSAPP';
        throw err;
      }
      if (lookup[0].jid) {
        targetJid = lookup[0].jid;
      }
    }
  } catch (lookupErr) {
    if (lookupErr.code === 'NOT_ON_WHATSAPP') throw lookupErr;
    // If onWhatsApp lookup hiccups transiently, proceed with standard JID
  }

  const sentMsg = await state.sock.sendMessage(targetJid, {
    image: buffer,
    mimetype: mimeType,
    ...(caption ? { caption: caption.slice(0, 2048) } : {})
  });

  return {
    provider: 'baileys',
    messageId: sentMsg?.key?.id || null,
    jid: targetJid
  };
};

module.exports = {
  getBaileysStatus,
  initBaileysIfSaved,
  connectBaileys,
  disconnectBaileys,
  sendImageViaBaileys
};
