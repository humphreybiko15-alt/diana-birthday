/* ══════════════════════════════════════════════════════════════════
   useLudoMultiplayer — React hook around LudoClient.

   Returns:
   { status, roomId, playerId, myIdx, myTurn, players, started,
     state, error, connect, create, join, leave, roll, move, ready, start }
   ══════════════════════════════════════════════════════════════════ */

import { useState, useEffect, useRef, useCallback } from 'react'
import { LudoClient } from './ludoMultiplayer.js'

function wsUrl() {
  if (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_WS_URL) return import.meta.env.VITE_WS_URL
  if (typeof location !== 'undefined') {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${proto}//${location.host}`
  }
  return 'ws://127.0.0.1:8080'
}

export function useLudoMultiplayer() {
  const clientRef = useRef(null)
  const [status, setStatus] = useState('connecting') // connecting | connected | disconnected | error
  const [roomId, setRoomId] = useState(null)
  const [playerId, setPlayerId] = useState(null)
  const [myIdx, setMyIdx] = useState(null)
  const [players, setPlayers] = useState([])
  const [started, setStarted] = useState(false)
  const [state, setState] = useState(null)
  const [error, setError] = useState(null)

  const onUpdate = useCallback((packet) => {
    switch (packet.type) {
      case 'connected': setStatus('connected'); break
      case 'joined':
        setRoomId(packet.data.roomId)
        setPlayerId(packet.data.playerId)
        setMyIdx(packet.data.myIdx)
        setPlayers(packet.data.players)
        setStarted(packet.data.started)
        setState(packet.data.state)
        setStatus('connected')
        break
      case 'state':
        setState(packet.data.state)
        setPlayers(packet.data.players)
        setStarted(packet.data.started)
        break
      case 'playerJoined':
        setPlayers(prev => (prev.find(p => p.id === packet.data.player.id) ? prev : [...prev, packet.data.player]))
        break
      case 'playerLeft':
        setPlayers(prev => prev.filter(p => p.id !== packet.data.playerId))
        break
      case 'gameOver':
        setStatus('ended')
        setState(packet.data.state)
        break
      case 'error': setError(packet.data); break
      case 'disconnected': setStatus('disconnected'); break
      default: break
    }
  }, [])

  const connect = useCallback(() => {
    const c = new LudoClient({ url: wsUrl() })
    clientRef.current = c
    c.onUpdate = onUpdate
    c.connect()
    return () => c.disconnect()
  }, [onUpdate])

  useEffect(() => {
    const cleanup = connect()
    return cleanup
  }, [connect])

  const create = useCallback((name) => {
    const c = clientRef.current
    if (!c) return
    setError(null)
    c.create(name)
  }, [])

  const join = useCallback((rid, name) => {
    const c = clientRef.current
    if (!c) return
    setError(null)
    c.join(rid, name)
  }, [])

  const leave = useCallback(() => {
    const c = clientRef.current
    if (!c) return
    setRoomId(null); setPlayerId(null); setMyIdx(null); setPlayers([]); setState(null); setStarted(false); setStatus('connecting')
    c.leave()
  }, [])

  const roll = useCallback(() => {
    const c = clientRef.current
    if (!c) return
    setError(null)
    c.roll()
  }, [])

  const move = useCallback((pieceIndex) => {
    const c = clientRef.current
    if (!c) return
    setError(null)
    c.move(pieceIndex)
  }, [])

  const toggleReady = useCallback((ready) => {
    const c = clientRef.current
    if (!c) return
    c.ready(ready)
  }, [])

  const start = useCallback(() => {
    const c = clientRef.current
    if (!c) return
    c.start()
  }, [])

  const myTurn = myIdx != null && state != null && state.currentPlayer === myIdx

  return {
    status, roomId, playerId, myIdx, myTurn, players, started, state, error,
    connect, create, join, leave, roll, move, ready: toggleReady, start,
  }
}
