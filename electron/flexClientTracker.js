// Tracks the MultiFlex GUI clients connected to each radio so the discovery
// packets SmartUnlink broadcasts can carry the same gui_client_* / inuse_*
// fields a real radio would. SmartSDR DAX and CAT bind to a GUI station by
// these fields and drop their session if the station is missing.
//
// For every enabled radio we keep one read-only TCP connection to the radio's
// API port and subscribe to client status ("sub client all").

const net = require('net');

const RADIO_API_PORT = 4992;
const LICENSED_CLIENTS = 4; // must match licensed_clients in the discovery packet
const RECONNECT_DELAY_MS = 5000;
const KEEPALIVE_DELAY_MS = 10000;

// Programs that connect to the radio but are not GUI clients. Compared against
// the whole program name (FlexRadio encodes spaces in values as 0x7F).
const NON_GUI_PROGRAM = /^(SmartSDR[\s_-]?)?(DAX|CAT)$/i;

const CLIENT_CONNECTED = /^S[0-9A-Fa-f]+\|client\s+(0x[0-9A-Fa-f]+)\s+connected(?:\s+(.*))?$/;
const CLIENT_DISCONNECTED = /^S[0-9A-Fa-f]+\|client\s+(0x[0-9A-Fa-f]+)\s+disconnected\b/;

// ip -> { socket, clients: Map<handle, client>, lastAttempt }
const trackers = new Map();

function parseKeyValues(str) {
  const values = {};
  for (const token of (str || '').split(/\s+/)) {
    const eq = token.indexOf('=');
    if (eq > 0) values[token.slice(0, eq)] = token.slice(eq + 1);
  }
  return values;
}

function isGuiClient(kv) {
  if (!kv.station) return false;
  const program = (kv.program || '').replace(/\x7f/g, ' ').trim();
  return !NON_GUI_PROGRAM.test(program);
}

// Apply one line of radio output to a client map. Exported for tests.
function applyStatusLine(clients, line) {
  const disc = line.match(CLIENT_DISCONNECTED);
  if (disc) {
    clients.delete(disc[1].toLowerCase());
    return;
  }

  const conn = line.match(CLIENT_CONNECTED);
  if (!conn) return;

  const handle = conn[1].toLowerCase();
  const kv = parseKeyValues(conn[2]);
  if (!isGuiClient(kv)) return;

  clients.set(handle, {
    handle: conn[1],
    station: kv.station,
    program: kv.program || '',
    host: kv.host || '',
    ip: kv.ip || ''
  });
}

// Build the discovery fields for a set of GUI clients. Exported for tests.
function buildDiscoveryState(clients) {
  const list = [...clients.values()];
  const join = (key) => list.map(c => c[key]).join(',');

  return {
    status: list.length > 0 ? 'In_Use' : 'Available',
    inuse_ip: join('ip'),
    inuse_host: join('host'),
    available_clients: String(Math.max(0, LICENSED_CLIENTS - list.length)),
    gui_client_handles: join('handle'),
    gui_client_stations: join('station'),
    gui_client_programs: join('program'),
    gui_client_hosts: join('host'),
    gui_client_ips: join('ip')
  };
}

function connect(ip, tracker) {
  tracker.lastAttempt = Date.now();
  const socket = new net.Socket();
  tracker.socket = socket;
  let buf = '';

  socket.setKeepAlive(true, KEEPALIVE_DELAY_MS);

  socket.connect(RADIO_API_PORT, ip, () => {
    socket.write('C1|sub client all\n');
  });

  socket.on('data', (chunk) => {
    buf += chunk.toString('ascii');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      applyStatusLine(tracker.clients, line);
    }
  });

  socket.on('error', (err) => {
    console.warn(`Client tracker for ${ip}: ${err.message}`);
  });

  socket.on('close', () => {
    // We can no longer see disconnects, so forget what we knew. The radio
    // reports all current clients again after we resubscribe.
    if (tracker.socket === socket) {
      tracker.socket = null;
      tracker.clients.clear();
    }
  });
}

// Make sure exactly the given radio IPs are tracked: start trackers for new
// IPs (retrying no faster than RECONNECT_DELAY_MS) and close the rest.
function syncTrackers(ips) {
  const wanted = new Set(ips.filter(Boolean));

  for (const [ip, tracker] of trackers) {
    if (!wanted.has(ip)) {
      if (tracker.socket) tracker.socket.destroy();
      trackers.delete(ip);
    }
  }

  for (const ip of wanted) {
    let tracker = trackers.get(ip);
    if (!tracker) {
      tracker = { socket: null, clients: new Map(), lastAttempt: 0 };
      trackers.set(ip, tracker);
    }
    if (!tracker.socket && Date.now() - tracker.lastAttempt >= RECONNECT_DELAY_MS) {
      connect(ip, tracker);
    }
  }
}

function getDiscoveryState(ip) {
  const tracker = trackers.get(ip);
  return buildDiscoveryState(tracker ? tracker.clients : new Map());
}

function stopAllTrackers() {
  syncTrackers([]);
}

module.exports = {
  LICENSED_CLIENTS,
  syncTrackers,
  getDiscoveryState,
  stopAllTrackers,
  applyStatusLine,
  buildDiscoveryState
};
