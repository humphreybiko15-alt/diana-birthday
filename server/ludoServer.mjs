/* ══════════════════════════════════════════════════════════════════
   Ludo multiplayer server — zero npm dependencies (Node built-ins only)

   Features:
   • HTTP static server for Vite production build (dist/)
   • WebSocket matchmaking + turn-based game relay
   • Server-authoritative: every roll/move validated with
     the same LudoLogic state machine (pure JS, deterministic)
   • 2–4 player rooms, room codes, host-start, ready toggle
   • Reconnection support (resume same seat)
   • Broadcasts full state after every change
   ══════════════════════════════════════════════════════════════════ */

import { createServer as createHttpServer } from 'node:http'
import { createReadStream, stat } from 'node:fs/promises'
import { join as pathJoin, extname, resolve, normalize, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { LudoLogic } from '../src/ludoLogic.js'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const PORT = Number(process.env.PORT || 8080)
const HOST = process.env.HOST || '127.0.0.1'
const STATIC_DIR = resolve(process.cwd(), 'dist')
const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const ROOM_ID_LEN = 6
const MAX_PLAYERS = 4
const MIN_PLAYERS = 2
const PING_INTERVAL_MS = 25000
const PONG_TIMEOUT_MS = 30000

/* ═══ Player & Room ═══ */

const PLAYER_COLORS = ['#e74c3c', '#f1c40f', '#2ecc71', '#3498db']

class Player {
  constructor(id, name, color) {
    this.id = id
    this.name = name
    this.color = color
    this.socket = null
    this.ready = false
    this.connected = true
  }
}

class Room {
  constructor(id) {
    this.id = id
    this.players = new Map() // Player.id -> Player
    this.hostId = null
    this.logic = null         // LudoLogic (set on start)
    this.started = false
    this.version = 0
  }

  colorFor(playerIdx) {
    return PLAYER_COLORS[playerIdx % PLAYER_COLORS.length]
  }

  broadcast(payload, exceptSocket) {
    const txt = encodeFrame(1, JSON.stringify(payload))
    for (const p of this.players.values()) {
      if (p.socket !== exceptSocket && p.socket && p.socket.readyState === 'open') p.socket.write(txt)
    }
  }

  payload() {
    return {
      type: 'state',
      room: this.id,
      version: this.version++,
      players: [...this.players.values()],
      started: this.started,
      state: this.logic ? this.logic.getState() : null,
    }
  }
}

const rooms = new Map()

function generateRoomId() {
  let id = ''
  for (let i = 0; i < ROOM_ID_LEN; i++) id += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)]
  return id
}

// ──────────────────────────────────────────────────────────────
// Message handlers (client → server, JSON text)
// ──────────────────────────────────────────────────────────────

function cmdCreate(socket, name) {
  const playerName = String(name || 'Guest').slice(0, 24) || 'Guest'
  let roomId
  do { roomId = generateRoomId() } while (rooms.has(roomId))
  const room = new Room(roomId)
  const playerId = randomUUID()
  const player = new Player(playerId, playerName, room.colorFor(0))
  room.players.set(playerId, player)
  room.hostId = playerId
  socket._playerId = playerId
  socket._roomId = roomId
  sendText(socket, { type: 'created', room: roomId, player: playerId, players: [...room.players.values()], state: room.payload() })
  console.log(`[multiplayer] room created ${roomId} by ${playerName}`)
}

function cmdJoin(socket, { room, name, playerId: resumeId }) {
  const roomId = String(room || '').trim().toUpperCase()
  const playerName = String(name || 'Guest').slice(0, 24) || 'Guest'
  const roomRef = rooms.get(roomId)
  if (!roomRef) return sendText(socket, { type: 'error', message: 'Room not found. Check the code and try again.' })
  if (roomRef.started) return sendText(socket, { type: 'error', message: 'Game already in progress.' })
  if (roomRef.players.size >= MAX_PLAYERS) return sendText(socket, { type: 'error', message: 'Room is full (max 4 players).' })

  let player = resumeId && roomRef.players.get(resumeId)
  const pid = player ? resumeId : randomUUID()
  if (!player) {
    player = new Player(pid, playerName, roomRef.colorFor(roomRef.players.size))
    roomRef.players.set(pid, player)
  } else {
    player.name = playerName
    player.socket = socket
    player.connected = true
    player.ready = false
  }
  socket._playerId = pid
  socket._roomId = roomId
  sendText(socket, { type: 'joined', room: roomId, player: pid, players: [...roomRef.players.values()], state: roomRef.payload() })
  roomRef.broadcast({ type: 'playerJoined', player, players: [...roomRef.players.values()] }, socket)
  console.log(`[multiplayer] ${playerName} joined room ${roomId} (id=${pid})`)
}

function cmdReady(socket, ready) {
  const roomId = socket._roomId
  const pid = socket._playerId
  if (!roomId || !pid) return
  const room = rooms.get(roomId)
  const player = room && room.players.get(pid)
  if (!player) return
  player.ready = ready === true
  room.broadcast(room.payload())
}

function cmdStart(socket) {
  const roomId = socket._roomId
  const pid = socket._playerId
  if (!roomId || !pid) return
  const room = rooms.get(roomId)
  if (!room) return
  if (room.hostId !== pid) return sendText(socket, { type: 'error', message: 'Only the host can start the game.' })
  if (room.started) return
  if (room.players.size < MIN_PLAYERS) return sendText(socket, { type: 'error', message: 'Need at least 2 players to start.' })
  const players = [...room.players.values()]
  const names = players.map(p => p.name)
  room.logic = new LudoLogic(players.length, names)
  room.started = true
  // reset player ready flags for new game
  for (const p of room.players.values()) p.ready = false
  room.broadcast(room.payload())
  console.log(`[multiplayer] game started in ${roomId} with ${players.length} players`)
}

function cmdRoll(socket) {
  const room = rooms.get(socket._roomId)
  const pid = socket._playerId
  if (!room || !room.started || !room.logic) return
  const player = room.players.get(pid)
  if (!player) return
  const idx = [...room.players.values()].indexOf(player)
  if (room.logic.getState().currentPlayer !== idx) return // not your turn
  if (room.logic.getState().isRolling) return
  // Server rolls: rollDice() sets diceValue, then finishRoll() applies 6-rules
  room.logic.rollDice()
  const result = room.logic.finishRoll()
  // broadcast new state (diceValue, currentPlayer, pieces, etc.)
  room.broadcast(room.payload())
  if (result.skipped) {
    console.log(`[multiplayer] 3 sixes skip turn in ${room.id}`)
  }
}

function cmdMove(socket, { pieceIndex }) {
  const room = rooms.get(socket._roomId)
  const pid = socket._playerId
  if (!room || !room.started || !room.logic) return
  const player = room.players.get(pid)
  if (!player) return
  const idx = [...room.players.values()].indexOf(player)
  if (room.logic.getState().currentPlayer !== idx) return // not your turn
  if (room.logic.getState().isRolling) return
  if (room.logic.getState().gameOver) return
  const pieceIdx = Number(pieceIndex)
  if (!Number.isInteger(pieceIdx) || pieceIdx < 0 || pieceIdx >= 4) return sendText(socket, { type: 'error', message: 'Invalid piece index.' })
  const result = room.logic.movePiece(pieceIdx)
  if (!result.valid) return sendText(socket, { type: 'error', message: 'Invalid move for that piece.' })
  room.broadcast(room.payload())
  if (room.logic.getState().gameOver) {
    console.log(`[multiplayer] ${room.players.get(room.hostId).name} wins in ${room.id}!`)
  }
}

function cmdLeave(socket) {
  removeSocket(socket)
}

function removeSocket(socket) {
  const roomId = socket._roomId
  const pid = socket._playerId
  if (!roomId || !pid) return
  const room = rooms.get(roomId)
  if (room) {
    const player = room.players.get(pid)
    if (player) { player.connected = false; player.socket = null }
    room.broadcast({ type: 'playerLeft', playerId: pid })
    if (room.players.size === 0) rooms.delete(roomId)
  }
  socket._roomId = null
  socket._playerId = null
}

/* ═══ WebSocket framing ═══ */

function acceptKey(key) { return createHash('sha1').update(key + WS_GUID).digest('base64') }

function unmask(data, mask) {
  const out = Buffer.allocUnsafe(data.length)
  for (let i = 0; i < data.length; i++) out[i] = data[i] ^ mask[i % 4]
  return out
}

function encodeFrame(opcode, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8')
  const len = body.length
  const header = [0x80 | opcode] // FIN = 1
  if (len < 126) { header.push(len) }
  else if (len < 65536) { header.push(126, (len >>> 8) & 0xff, len & 0xff) }
  else { header.push(127, 0, 0, 0, 0, (len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff) }
  return Buffer.concat([Buffer.from(header), body])
}

function sendText(socket, obj) {
  if (socket.readyState !== 'open') return false
  socket.write(encodeFrame(1, JSON.stringify(obj)))
  return true
}

function sendClose(socket, code = 1000) { const body = Buffer.alloc(2); body.writeUInt16BE(code, 0); socket.write(encodeFrame(8, body)); socket.end() }

function handleMessage(socket, msg) {
  if (!msg || typeof msg.type !== 'string') return
  switch (msg.type) {
    case 'create': cmdCreate(socket, msg.name); break
    case 'join': cmdJoin(socket, msg); break
    case 'ready': cmdReady(socket, msg.ready); break
    case 'start': cmdStart(socket); break
    case 'roll': cmdRoll(socket); break
    case 'move': cmdMove(socket, msg); break
    case 'leave': cmdLeave(socket); break
    default: sendText(socket, { type: 'error', message: 'Unknown command.' })
  }
}

function handleData(socket, chunk) {
  let buf = Buffer.concat([socket._wsBuf || Buffer.alloc(0), chunk])
  socket._wsBuf = null
  let more = true
  while (more) {
    if (buf.length < 2) { more = false; break }
    const b0 = buf[0], b1 = buf[1]
    const fin = !!(b0 & 0x80), opcode = b0 & 0x0f, masked = !!(b1 & 0x80)
    let len = b1 & 0x7f, offset = 2, payloadLen
    if (len === 126) { if (buf.length < 4) { more = false; break } payloadLen = buf.readUInt16BE(2); offset = 4 }
    else if (len === 127) { if (buf.length < 10) { more = false; break } // 64-bit high 32 bits must be 0; handled as 32-bit for normal sizes
      const high = buf.readUInt32BE(2); if (high !== 0) { sendText(socket, { type: 'error', message: 'Frame too large.' }); removeSocket(socket); return }
      payloadLen = Number(buf.readUInt32BE(6)); offset = 10 }
    else payloadLen = len
    if (masked) { if (buf.length < offset + 4) { more = false; break } offset += 4 }
    if (buf.length < offset + payloadLen) { more = false; break }
    const frameEnd = offset + payloadLen
    let payload = buf.subarray(offset, frameEnd)
    if (masked) payload = unmask(payload, buf.subarray(offset - 4, offset))
    buf = buf.subarray(frameEnd)

    switch (opcode) {
      case 1: // text → JSON
        try { handleMessage(socket, JSON.parse(payload.toString('utf8'))) } catch { sendText(socket, { type: 'error', message: 'Invalid message format.' }) }
        break
      case 9: // ping → pong
        socket.write(encodeFrame(10, payload))
        break
      case 10: // pong → reset timeout
        break
      case 8: // close → echo, end socket
        socket.write(encodeFrame(8, payload)); socket.end()
        break
      default: break
    }
  }
}

// ── Initialize WS per socket (handled via server.on('upgrade'))
function initWebSocket(socket) {
  socket._wsBuf = Buffer.alloc(0)
  socket.readyState = 'open'

  // handshake response
  const key = socket._requestKey
  if (!key) { socket.end(); return }
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    '',
    ''
  ].join('\r\n')
  socket.write(headers)

  // ping/pong timers
  let pingTimer, pongTimer
  const resetPong = () => { if (pongTimer) clearTimeout(pongTimer); pongTimer = setTimeout(() => { try { socket.end() } catch {} }, PONG_TIMEOUT_MS) }
  const startPing = () => { if (pingTimer) clearInterval(pingTimer); pingTimer = setInterval(() => { if (socket.readyState === 'open') socket.write(encodeFrame(9, Buffer.alloc(0))) }, PING_INTERVAL_MS); resetPong() }
  startPing()

  socket.on('data', chunk => handleData(socket, chunk))
  socket.on('error', () => { removeSocket(socket) })
  socket.on('close', () => { if (pingTimer) clearInterval(pingTimer); if (pongTimer) clearTimeout(pongTimer); removeSocket(socket) })
}

/* ═══ HTTP static + SPA (base /diana-birthday/) ═══ */

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontoff',
}

function safePath(requested) {
  let p = requested
  // strip base prefix
  if (p.startsWith('/diana-birthday/')) p = p.slice('/diana-birthday/'.length)
  else if (p === '/diana-birthday') p = 'index.html'
  if (!p.startsWith('/')) p = '/' + p
  // resolve, reject traversal
  const target = normalize(pathJoin(STATIC_DIR, p))
  if (target !== STATIC_DIR && !target.startsWith(STATIC_DIR + pathJoin(sep))) return null
  return target
}

async function serveFile(res, filePath) {
  try { await stat(filePath) } catch { return false }
  const ext = extname(filePath).toLowerCase()
  res.setHeader('Content-Type', CONTENT_TYPES[ext] || 'application/octet-stream')
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
  const stream = createReadStream(filePath)
  stream.on('error', () => res.end())
  stream.pipe(res)
  return true
}

async function handleHttp(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
  const pathname = url.pathname

  // ─── WebSocket upgrade ───
  if ((req.headers['upgrade'] || '').toLowerCase() === 'websocket') {
    initWebSocket(req, req.socket)
    return
  }

  // ─── Redirect root → base path ───
  if (pathname === '/' || pathname === '') {
    res.writeHead(301, { Location: '/diana-birthday/' })
    res.end()
    return
  }

  // ─── Only serve under /diana-birthday/ ───
  if (!pathname.startsWith('/diana-birthday/')) {
    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('Not found')
    return
  }

  // ─── Attempt static file ───
  let filePath = safePath(pathname)
  if (!filePath) { res.writeHead(403); res.end('Forbidden'); return }
  const served = await serveFile(res, filePath)
  if (served) return

  // ─── SPA fallback: any missing path under base → index.html ───
  const indexPath = pathJoin(STATIC_DIR, 'index.html')
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache')
  try { createReadStream(indexPath).pipe(res) } catch { res.writeHead(500); res.end('Server error') }
}

function createServer() {
  const server = createHttpServer(handleHttp)
  // capture _requestKey on upgrade to avoid parsing twice
  server.on('upgrade', (req, socket, head) => {
    if ((req.headers['upgrade'] || '').toLowerCase() !== 'websocket') { socket.end(); return }
    socket._requestKey = req.headers['sec-websocket-key']
    initWebSocket(req, socket, head)
  })
  return server
}

// ── Direct run (node server) ──
if (import.meta.main) {
  const srv = createServer()
  srv.listen(PORT, HOST, () => console.log(`[multiplayer] listening on http://${HOST}:${PORT}`))
  console.log(`[multiplayer] open your browser at http://${HOST}:${PORT}/diana-birthday/`)
}
