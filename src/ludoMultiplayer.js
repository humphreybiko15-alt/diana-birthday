/* ══════════════════════════════════════════════════════════════════
   Ludo multiplayer client — framework-free WebSocket engine.

   Runs in browser (native WebSocket) or Node (built-in WebSocket client).
   Communicates with ludoServer.mjs using JSON-over-text frames.

   API:
   - new LudoClient({ url }) — creates connection; call .connect()
   - onupdate callback: receives { type, data } packets
   - .create(name), .join(roomId, name), .leave()
   - .roll(), .move(pieceIndex), .ready(ready), .start()
   - State derived from onupdate packets: myIndex, myTurn, state, started, etc.
   ══════════════════════════════════════════════════════════════════ */

// ─── URL resolution ──────────────────────────────────────────────
function defaultUrl() {
  if (typeof location !== 'undefined') {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${proto}//${location.host}`
  }
  return 'ws://127.0.0.1:8080'
}

const DEFAULT_URL = defaultUrl()

export class LudoClient {
  constructor({ url } = {}) {
    this.url = url || DEFAULT_URL
    this.socket = null
    this.connected = false
    this.roomId = null
    this.playerId = null
    this.myIdx = null           // index into players array (join order)
    this.state = null           // snapshot from last 'state' packet
    this.players = []           // [{id, name, color, ready, connected}]
    this.started = false
    this.error = null
    this.onUpdate = null        // callback({type, data})
    this._rejoin = { roomId: null, playerId: null }
  }

  /* ── Lifecycle ── */

  connect() {
    if (this.socket) this.disconnect()
    this.socket = new WebSocket(this.url)
    this.socket.onopen = () => this._onOpen()
    this.socket.onmessage = e => this._onMessage(e.data)
    this.socket.onerror = () => this._onError()
    this.socket.onclose = () => this._onClose()
  }

  disconnect() {
    if (this.socket) { this.socket.close(); this.socket = null }
    this.connected = false
    this.roomId = null
    this.playerId = null
    this.myIdx = null
  }

  /* ── Room control ── */

  create(name) {
    if (!this.connected) { this.error = 'Not connected'; if (this.onUpdate) this.onUpdate({ type: 'error', data: 'Not connected' }); return }
    this.send({ type: 'create', name })
  }

  join(roomId, name) {
    if (!this.connected) { this.error = 'Not connected'; if (this.onUpdate) this.onUpdate({ type: 'error', data: 'Not connected' }); return }
    this.send({ type: 'join', room: String(roomId), name: String(name || 'Guest') })
    // store for possible rejoin
    this._rejoin = { roomId: String(roomId), playerId: null } // server assigns; resume later if reconnect
  }

  leave() {
    if (!this.connected) return
    this.send({ type: 'leave' })
    this.disconnect()
  }

  /* ── Game actions ── */

  roll() {
    if (!this.connected) return
    // client-side turn gating is the hook's responsibility;
    // we just send. The server will reject with error packet if not your turn.
    this.send({ type: 'roll' })
  }

  move(pieceIndex) {
    if (!this.connected) return
    this.send({ type: 'move', pieceIndex })
  }

  ready(ready) {
    if (!this.connected) return
    this.send({ type: 'ready', ready: ready === true })
  }

  start() {
    if (!this.connected) return
    this.send({ type: 'start' })
  }

  /* ── Helpers ── */

  send(obj) {
    if (this.socket.readyState !== 'open') return
    this.socket.send(JSON.stringify(obj))
  }

  /* ── WebSocket event handlers ── */

  _onOpen() {
    this.connected = true
    this.error = null
    if (this._rejoin.roomId && this._rejoin.playerId) {
      // try to resume the seat we left
      this.join(this._rejoin.roomId, this._rejoin.playerName || 'Guest')
    }
    if (this.onUpdate) this.onUpdate({ type: 'connected', data: { url: this.url } })
  }

  _onMessage(raw) {
    try {
      const msg = JSON.parse(raw)
      this._processMessage(msg)
    } catch {
      if (this.onUpdate) this.onUpdate({ type: 'error', data: 'Invalid message format' })
    }
  }

  _processMessage(msg) {
    switch (msg.type) {
      case 'connected': this._handleConnected(msg.data); break
      case 'joined': this._handleJoined(msg.data); break
      case 'error': this._handleError(msg.data); break
      case 'state': this._handleState(msg.data); break
      case 'playerJoined': this._handlePlayerJoined(msg.data); break
      case 'playerLeft': this._handlePlayerLeft(msg.data); break
      case 'gameOver': this._handleGameOver(msg.data); break
      case 'disconnected': this._handleDisconnected(msg.data); break
      default: if (this.onUpdate) this.onUpdate({ type: 'error', data: 'Unknown message type' })
    }
  }

  _handleConnected(d) { this.connected = true; if (this.onUpdate) this.onUpdate({ type: 'connected', data: d }) }

  _handleJoined(d) {
    this.roomId = d.room
    this.playerId = d.player
    this.myIdx = d.myIdx
    this.players = d.players
    this.started = d.started
    this.state = d.state
    if (this.onUpdate) this.onUpdate({ type: 'joined', data: { roomId: this.roomId, playerId: this.playerId, myIdx: this.myIdx, players: this.players, started: this.started, state: this.state } })
  }

  _handleError(msg) { this.error = msg; if (this.onUpdate) this.onUpdate({ type: 'error', data: msg }) }

  _handleState(d) {
    this.state = d.state
    this.players = d.players
    this.started = d.started
    if (this.onUpdate) this.onUpdate({ type: 'state', data: { state: this.state, players: this.players, started: this.started, myIdx: this.myIdx } })
  }

  _handlePlayerJoined(d) {
    this.players.push(d.player)
    if (this.onUpdate) this.onUpdate({ type: 'playerJoined', data: { player: d.player, players: this.players } })
  }

  _handlePlayerLeft(d) {
    this.players = this.players.filter(p => p.id !== d.playerId)
    if (this.onUpdate) this.onUpdate({ type: 'playerLeft', data: { playerId: d.playerId, players: this.players } })
  }

  _handleGameOver(d) {
    if (this.onUpdate) this.onUpdate({ type: 'gameOver', data: { winner: d.winner, state: d.state } })
  }

  _handleDisconnected(d) {
    this.connected = false
    this.roomId = null
    this.playerId = null
    this.myIdx = null
    this.state = null
    this.players = []
    if (this.onUpdate) this.onUpdate({ type: 'disconnected', data: d })
  }
}
