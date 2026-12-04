"use client"

import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { parseYouTubeVideoId } from '../src/youtube'

type Room = { id: string; name: string; displayName: string }
type Participant = { id: string; name: string }
type RemoteParticipant = Participant & { stream?: MediaStream }
type YouTubeSearchResult = { videoId: string; title: string; channelTitle: string; thumbnail: string }
type YouTubeRoomState = { videoId: string; time: number; isPlaying: boolean; updatedAt: number }
type SignalMessage =
  | { type: 'connected'; clientId: string }
  | { type: 'room-joined'; clientId: string; peers: Participant[]; youtubeState?: YouTubeRoomState }
  | { type: 'peer-joined'; peer: Participant }
  | { type: 'peer-left'; peerId: string }
  | { type: 'signal'; from: string; payload: RTCSessionDescriptionInit | RTCIceCandidateInit }
  | { type: 'youtube'; payload: YouTubeCommand }
  | { type: 'error'; message: string }
type YouTubeCommand = { videoId: string; action: 'load' | 'play' | 'pause' | 'seek'; time?: number }

type YouTubePlayer = {
  cueVideoById: (videoId: string, startSeconds?: number) => void
  destroy: () => void
  getCurrentTime: () => number
  getPlayerState: () => number
  loadVideoById: (videoId: string, startSeconds?: number) => void
  playVideo: () => void
  pauseVideo: () => void
  seekTo: (seconds: number, allowSeekAhead: boolean) => void
}
type YouTubeApi = {
  Player: new (
    element: HTMLElement,
    options: {
      videoId?: string
      playerVars?: Record<string, string | number>
      events: {
        onReady: () => void
        onStateChange: (event: { data: number }) => void
      }
    },
  ) => YouTubePlayer
}
declare global {
  interface Window {
    YT?: YouTubeApi
    onYouTubeIframeAPIReady?: () => void
  }
}

const rtcConfiguration: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    ...(process.env.NEXT_PUBLIC_TURN_URL
      ? [{
          urls: process.env.NEXT_PUBLIC_TURN_URL,
          username: process.env.NEXT_PUBLIC_TURN_USERNAME,
          credential: process.env.NEXT_PUBLIC_TURN_CREDENTIAL,
        }]
      : []),
  ],
}
const configuredLocalSignalUrl = process.env.NEXT_PUBLIC_SIGNAL_SERVER_URL?.replace(/\/+$/, '')
const configuredLocalWebSocketUrl = configuredLocalSignalUrl
  ?.replace(/^http:/, 'ws:')
  .replace(/^https:/, 'wss:')

function loadYouTubeApi(): Promise<YouTubeApi> {
  if (window.YT) return Promise.resolve(window.YT)
  return new Promise((resolve, reject) => {
    const previousCallback = window.onYouTubeIframeAPIReady
    window.onYouTubeIframeAPIReady = () => {
      previousCallback?.()
      if (window.YT) resolve(window.YT)
    }

    if (!document.querySelector('script[src="https://www.youtube.com/iframe_api"]')) {
      const script = document.createElement('script')
      script.src = 'https://www.youtube.com/iframe_api'
      script.async = true
      script.onerror = () => reject(new Error('YouTube iframe API failed to load.'))
      document.head.append(script)
    }
  })
}

function MediaTile({
  name,
  stream,
  local = false,
  cameraOff = false,
}: {
  name: string
  stream?: MediaStream
  local?: boolean
  cameraOff?: boolean
}) {
  const videoRef = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = stream ?? null
  }, [stream])

  return (
    <div className={`video-tile${local ? ' local-tile' : ''}`}>
      <video ref={videoRef} autoPlay playsInline muted={local} className={cameraOff ? 'video-hidden' : ''} />
      {(!stream || cameraOff || stream.getVideoTracks().every((track) => track.readyState !== 'live')) && (
        <div className="avatar-placeholder">{name.slice(0, 1).toUpperCase()}</div>
      )}
      <span className="tile-name">{name}{local ? ' (you)' : ''}</span>
      {local && <span className="tile-live"><i /> You</span>}
    </div>
  )
}

export default function App() {
  const [name, setName] = useState('')
  const [roomInput, setRoomInput] = useState('')
  const [room, setRoom] = useState<Room | null>(null)
  const [localStream, setLocalStream] = useState<MediaStream>()
  const [displayStream, setDisplayStream] = useState<MediaStream>()
  const [remoteParticipants, setRemoteParticipants] = useState<RemoteParticipant[]>([])
  const [cameraEnabled, setCameraEnabled] = useState(true)
  const [microphoneEnabled, setMicrophoneEnabled] = useState(true)
  const [includeSystemAudio, setIncludeSystemAudio] = useState(true)
  const [sharingScreen, setSharingScreen] = useState(false)
  const [videoId, setVideoId] = useState('')
  const [youtubeQuery, setYoutubeQuery] = useState('')
  const [youtubeResults, setYoutubeResults] = useState<YouTubeSearchResult[]>([])
  const [youtubeNextPageToken, setYoutubeNextPageToken] = useState('')
  const [youtubeSearchMessage, setYoutubeSearchMessage] = useState('')
  const [searchingYouTube, setSearchingYouTube] = useState(false)
  const [copyLabel, setCopyLabel] = useState('Copy invite')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [connection, setConnection] = useState<'connecting' | 'connected' | 'disconnected'>('connecting')
  const [localTime, setLocalTime] = useState('')

  const socketRef = useRef<WebSocket | undefined>(undefined)
  const localStreamRef = useRef<MediaStream | undefined>(undefined)
  const displayStreamRef = useRef<MediaStream | undefined>(undefined)
  const peerConnectionsRef = useRef(new Map<string, RTCPeerConnection>())
  const remoteStreamsRef = useRef(new Map<string, MediaStream>())
  const screenAudioSendersRef = useRef(new Map<string, RTCRtpSender>())
  const makingOfferRef = useRef(new Map<string, boolean>())
  const ignoredOffersRef = useRef(new Map<string, boolean>())
  const remoteNamesRef = useRef(new Map<string, string>())
  const pendingCandidatesRef = useRef(new Map<string, RTCIceCandidateInit[]>())
  const clientIdRef = useRef('')
  const youtubePlayerRef = useRef<YouTubePlayer | undefined>(undefined)
  const youtubeReadyRef = useRef(false)
  const suppressYouTubeSyncRef = useRef(false)
  const youtubeContainerRef = useRef<HTMLDivElement>(null)
  const videoIdRef = useRef('')
  const youtubeCommandRef = useRef<YouTubeCommand | undefined>(undefined)
  const playerVideoIdRef = useRef('')
  const youtubeSearchControllerRef = useRef<AbortController | undefined>(undefined)

  useEffect(() => {
    setRoomInput(new URLSearchParams(window.location.search).get('room') ?? '')
  }, [])

  const send = useCallback((message: unknown) => {
    const socket = socketRef.current
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
  }, [])

  const openPeerConnection = useCallback((participant: Participant) => {
    const existing = peerConnectionsRef.current.get(participant.id)
    if (existing) return existing

    remoteNamesRef.current.set(participant.id, participant.name)
    setRemoteParticipants((current) => current.some((peer) => peer.id === participant.id)
      ? current.map((peer) => peer.id === participant.id ? { ...peer, name: participant.name } : peer)
      : [...current, participant])

    const connection = new RTCPeerConnection(rtcConfiguration)
    peerConnectionsRef.current.set(participant.id, connection)
    const sharedVideoTrack = displayStreamRef.current?.getVideoTracks()[0]
    for (const track of localStreamRef.current?.getTracks() ?? []) {
      if (track.kind !== 'video' || !sharedVideoTrack) connection.addTrack(track, localStreamRef.current!)
    }
    if (sharedVideoTrack && displayStreamRef.current) {
      connection.addTrack(sharedVideoTrack, displayStreamRef.current)
    }
    const displayAudioTrack = displayStreamRef.current?.getAudioTracks()[0]
    if (displayAudioTrack) {
      screenAudioSendersRef.current.set(
        participant.id,
        connection.addTrack(displayAudioTrack, displayStreamRef.current!),
      )
    }

    connection.ontrack = (event) => {
      const stream = remoteStreamsRef.current.get(participant.id) ?? new MediaStream()
      if (!stream.getTracks().some((track) => track.id === event.track.id)) stream.addTrack(event.track)
      remoteStreamsRef.current.set(participant.id, stream)
      setRemoteParticipants((current) => current.map((peer) =>
        peer.id === participant.id ? { ...peer, stream } : peer,
      ))
    }
    connection.onicecandidate = (event) => {
      if (event.candidate) send({ type: 'signal', target: participant.id, payload: event.candidate.toJSON() })
    }
    connection.onnegotiationneeded = async () => {
      makingOfferRef.current.set(participant.id, true)
      try {
        await connection.setLocalDescription()
        if (connection.localDescription) {
          send({ type: 'signal', target: participant.id, payload: connection.localDescription })
        }
      } catch (reason) {
        setError(reason instanceof Error ? `Could not establish a call: ${reason.message}` : 'Could not establish a call.')
      } finally {
        makingOfferRef.current.set(participant.id, false)
      }
    }
    connection.onconnectionstatechange = () => {
      if (connection.connectionState === 'failed') {
        setError('A participant connection failed. Check your network or configure a TURN relay server.')
      }
    }
    return connection
  }, [send])

  const handleSignal = useCallback(async (from: string, payload: RTCSessionDescriptionInit | RTCIceCandidateInit) => {
    const participant = { id: from, name: remoteNamesRef.current.get(from) ?? 'Guest' }
    const connection = openPeerConnection(participant)

    if ('type' in payload && payload.type) {
      const description = payload as RTCSessionDescriptionInit
      const readyForOffer = !makingOfferRef.current.get(from) && connection.signalingState === 'stable'
      const offerCollision = description.type === 'offer' && !readyForOffer
      const polite = clientIdRef.current > from
      if (offerCollision && !polite) {
        ignoredOffersRef.current.set(from, true)
        return
      }
      ignoredOffersRef.current.set(from, false)
      if (offerCollision && polite) await connection.setLocalDescription({ type: 'rollback' })

      await connection.setRemoteDescription(description)
      for (const candidate of pendingCandidatesRef.current.get(from) ?? []) {
        await connection.addIceCandidate(candidate)
      }
      pendingCandidatesRef.current.delete(from)

      if (description.type === 'offer') {
        const answer = await connection.createAnswer()
        await connection.setLocalDescription(answer)
        if (connection.localDescription) {
          send({ type: 'signal', target: from, payload: connection.localDescription })
        }
      }
      return
    }

    const candidate = payload as RTCIceCandidateInit
    if (ignoredOffersRef.current.get(from)) return
    if (connection.remoteDescription) {
      await connection.addIceCandidate(candidate)
    } else {
      const candidates = pendingCandidatesRef.current.get(from) ?? []
      candidates.push(candidate)
      pendingCandidatesRef.current.set(from, candidates)
    }
  }, [openPeerConnection, send])

  const broadcastYouTube = useCallback((command: YouTubeCommand) => {
    send({ type: 'youtube', payload: command })
  }, [send])

  const applyYouTubeCommand = useCallback((command: YouTubeCommand) => {
    youtubeCommandRef.current = command
    videoIdRef.current = command.videoId
    setVideoId(command.videoId)
    const player = youtubePlayerRef.current
    if (!youtubeReadyRef.current || !player) return
    suppressYouTubeSyncRef.current = true
    const changedVideo = playerVideoIdRef.current !== command.videoId
    if (command.action === 'load') {
      player.cueVideoById(command.videoId, command.time ?? 0)
      playerVideoIdRef.current = command.videoId
    }
    if (command.action === 'play') {
      if (changedVideo) {
        player.loadVideoById(command.videoId, command.time ?? 0)
        playerVideoIdRef.current = command.videoId
      } else {
        if (command.time !== undefined) player.seekTo(command.time, true)
        player.playVideo()
      }
    }
    if (command.action === 'pause') {
      if (changedVideo) {
        player.cueVideoById(command.videoId, command.time ?? 0)
        playerVideoIdRef.current = command.videoId
      } else {
        if (command.time !== undefined) player.seekTo(command.time, true)
        player.pauseVideo()
      }
    }
    if (command.action === 'seek' && command.time !== undefined) {
      if (changedVideo) {
        player.cueVideoById(command.videoId, command.time)
        playerVideoIdRef.current = command.videoId
      } else {
        player.seekTo(command.time, true)
      }
    }
    window.setTimeout(() => { suppressYouTubeSyncRef.current = false }, 1200)
  }, [])

  useEffect(() => {
    if (!room) return
    let active = true
    let reconnectTimer: number | undefined
    let reconnectAttempts = 0
    let currentSocket: WebSocket | undefined
    const socketUrl = process.env.NODE_ENV === 'development'
      ? `${configuredLocalWebSocketUrl ?? `ws://${window.location.hostname}:3001`}/signal`
      : `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/signal`
    const clearPeerConnections = () => {
      for (const connection of peerConnectionsRef.current.values()) connection.close()
      peerConnectionsRef.current.clear()
      remoteNamesRef.current.clear()
      remoteStreamsRef.current.clear()
      screenAudioSendersRef.current.clear()
      makingOfferRef.current.clear()
      ignoredOffersRef.current.clear()
      pendingCandidatesRef.current.clear()
      setRemoteParticipants([])
    }

    const connect = () => {
      if (!active) return
      const socket = new WebSocket(socketUrl)
      currentSocket = socket
      socketRef.current = socket
      setConnection('connecting')

      socket.onopen = () => {
        if (active) send({ type: 'join', roomId: room.id, name: room.displayName })
      }
      socket.onmessage = (event) => {
        if (!active) return
        try {
          const message = JSON.parse(event.data as string) as SignalMessage
          if (message.type === 'connected') clientIdRef.current = message.clientId
          if (message.type === 'room-joined') {
            clientIdRef.current = message.clientId
            reconnectAttempts = 0
            setConnection('connected')
            for (const peer of message.peers) {
              remoteNamesRef.current.set(peer.id, peer.name)
              openPeerConnection(peer)
            }
            if (message.youtubeState) {
              const { videoId: sharedVideoId, time, isPlaying, updatedAt } = message.youtubeState
              const currentTime = time + (isPlaying ? Math.max(0, Date.now() - updatedAt) / 1000 : 0)
              applyYouTubeCommand({
                videoId: sharedVideoId,
                action: isPlaying ? 'play' : 'pause',
                time: currentTime,
              })
            }
          }
          if (message.type === 'peer-joined') openPeerConnection(message.peer)
          if (message.type === 'peer-left') {
            peerConnectionsRef.current.get(message.peerId)?.close()
            peerConnectionsRef.current.delete(message.peerId)
            remoteStreamsRef.current.delete(message.peerId)
            screenAudioSendersRef.current.delete(message.peerId)
            makingOfferRef.current.delete(message.peerId)
            ignoredOffersRef.current.delete(message.peerId)
            pendingCandidatesRef.current.delete(message.peerId)
            remoteNamesRef.current.delete(message.peerId)
            setRemoteParticipants((current) => current.filter((peer) => peer.id !== message.peerId))
          }
          if (message.type === 'signal') {
            void handleSignal(message.from, message.payload).catch((reason: unknown) => {
              setError(reason instanceof Error ? `Call setup failed: ${reason.message}` : 'Call setup failed.')
            })
          }
          if (message.type === 'youtube') applyYouTubeCommand(message.payload)
          if (message.type === 'error') setError(message.message)
        } catch {
          setError('The meeting server sent an unreadable response.')
        }
      }
      socket.onclose = () => {
        if (!active) return
        setConnection('disconnected')
        clientIdRef.current = ''
        clearPeerConnections()
        const delay = Math.min(1000 * 2 ** reconnectAttempts, 30_000)
        reconnectAttempts += 1
        reconnectTimer = window.setTimeout(connect, delay)
      }
      socket.onerror = () => {
        if (active) setError('Could not connect to the meeting server. Reconnecting…')
      }
    }

    connect()

    return () => {
      active = false
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer)
      currentSocket?.close()
      if (socketRef.current === currentSocket) socketRef.current = undefined
      clearPeerConnections()
    }
  }, [room, send, openPeerConnection, handleSignal, applyYouTubeCommand])

  useEffect(() => {
    if (!room || !youtubeContainerRef.current) return
    let cancelled = false
    let syncTimer: number | undefined
    void loadYouTubeApi().then((api) => {
      if (cancelled || !youtubeContainerRef.current) return
      youtubePlayerRef.current?.destroy()
      youtubeReadyRef.current = false
      youtubePlayerRef.current = new api.Player(youtubeContainerRef.current, {
        playerVars: { enablejsapi: 1, origin: window.location.origin, rel: 0 },
        events: {
          onReady: () => {
            youtubeReadyRef.current = true
            if (youtubeCommandRef.current) applyYouTubeCommand(youtubeCommandRef.current)
          },
          onStateChange: (event) => {
            if (suppressYouTubeSyncRef.current || !videoIdRef.current) return
            if (event.data === 1) {
              broadcastYouTube({
                videoId: videoIdRef.current,
                action: 'play',
                time: youtubePlayerRef.current?.getCurrentTime(),
              })
            } else if (event.data === 2) {
              broadcastYouTube({
                videoId: videoIdRef.current,
                action: 'pause',
                time: youtubePlayerRef.current?.getCurrentTime(),
              })
            }
          },
        },
      })
      let previousSample: { time: number; sampledAt: number; isPlaying: boolean } | undefined
      syncTimer = window.setInterval(() => {
        const player = youtubePlayerRef.current
        if (!youtubeReadyRef.current || !player || !videoIdRef.current) return
        const sampledAt = Date.now()
        const time = player.getCurrentTime()
        const isPlaying = player.getPlayerState() === 1
        const expectedTime = previousSample
          ? previousSample.time + (previousSample.isPlaying ? (sampledAt - previousSample.sampledAt) / 1000 : 0)
          : time
        const seekThreshold = previousSample?.isPlaying ? 2.5 : 0.75
        if (previousSample && Math.abs(time - expectedTime) > seekThreshold && !suppressYouTubeSyncRef.current) {
          broadcastYouTube({ videoId: videoIdRef.current, action: 'seek', time })
        }
        previousSample = { time, sampledAt, isPlaying }
      }, 500)
    }).catch(() => setError('YouTube player could not be loaded. Check your internet connection.'))

    return () => {
      cancelled = true
      if (syncTimer !== undefined) window.clearInterval(syncTimer)
      youtubePlayerRef.current?.destroy()
      youtubePlayerRef.current = undefined
      youtubeReadyRef.current = false
      playerVideoIdRef.current = ''
    }
  }, [room, videoId, broadcastYouTube, applyYouTubeCommand])

  useEffect(() => {
    const updateTime = () => setLocalTime(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
    updateTime()
    const timer = window.setInterval(updateTime, 30_000)
    return () => window.clearInterval(timer)
  }, [])

  const enterRoom = async (event: FormEvent<HTMLFormElement>, existingRoomId?: string) => {
    event.preventDefault()
    setError('')
    const displayName = name.trim()
    const roomId = existingRoomId ?? (roomInput.trim() || crypto.randomUUID().slice(0, 8))
    if (!displayName) {
      setError('Add your name before joining the room.')
      return
    }
    if (localStreamRef.current) return

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
      localStreamRef.current = stream
      setLocalStream(stream)
      setMicrophoneEnabled(true)
      setCameraEnabled(true)
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : 'Camera and microphone access was not granted.'
      setError(`Joining without camera or microphone: ${message}`)
    }

    setRoom({ id: roomId, name: roomId, displayName })
  }

  const leaveRoom = () => {
    socketRef.current?.close()
    displayStreamRef.current?.getTracks().forEach((track) => track.stop())
    localStreamRef.current?.getTracks().forEach((track) => track.stop())
    displayStreamRef.current = undefined
    localStreamRef.current = undefined
    setDisplayStream(undefined)
    setLocalStream(undefined)
    setSharingScreen(false)
    setRoom(null)
    setVideoId('')
    videoIdRef.current = ''
    setError('')
    setNotice('')
  }

  const toggleMicrophone = () => {
    const enabled = !microphoneEnabled
    for (const track of localStreamRef.current?.getAudioTracks() ?? []) track.enabled = enabled
    setMicrophoneEnabled(enabled)
  }

  const toggleCamera = () => {
    const enabled = !cameraEnabled
    for (const track of localStreamRef.current?.getVideoTracks() ?? []) track.enabled = enabled
    setCameraEnabled(enabled)
  }

  const stopScreenShare = async () => {
    const displayStream = displayStreamRef.current
    if (!displayStream) return
    displayStream.getTracks().forEach((track) => track.stop())
    displayStreamRef.current = undefined
    setDisplayStream(undefined)
    setSharingScreen(false)
    const cameraTrack = localStreamRef.current?.getVideoTracks()[0] ?? null
    for (const [peerId, connection] of peerConnectionsRef.current) {
      try {
        const videoSender = connection.getSenders().find((sender) => sender.track?.kind === 'video')
        if (videoSender) await videoSender.replaceTrack(cameraTrack)
        const audioSender = screenAudioSendersRef.current.get(peerId)
        if (audioSender) await audioSender.replaceTrack(null)
      } catch (reason) {
        setError(reason instanceof Error ? `Stopped sharing, but a participant's media could not be updated: ${reason.message}` : 'Stopped sharing, but a participant media connection could not be updated.')
      }
    }
  }

  const toggleScreenShare = async () => {
    if (sharingScreen) {
      await stopScreenShare()
      return
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setError('Screen sharing is not available in this browser. Try a modern desktop browser over HTTPS or localhost.')
      return
    }

    try {
      let stream: MediaStream
      let audioRequestUnavailable = false
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 30, max: 30 } },
          audio: includeSystemAudio,
        })
      } catch (reason) {
        if (!includeSystemAudio || !(reason instanceof TypeError)) throw reason
        stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
        audioRequestUnavailable = true
      }
      const videoTrack = stream.getVideoTracks()[0]
      if (!videoTrack) {
        stream.getTracks().forEach((track) => track.stop())
        setError('The selected screen source did not provide a video track.')
        return
      }
      displayStreamRef.current = stream
      setDisplayStream(stream)
      setSharingScreen(true)
      videoTrack.onended = () => { void stopScreenShare() }

      for (const [peerId, connection] of peerConnectionsRef.current) {
        try {
          const videoSender = connection.getSenders().find((sender) => sender.track?.kind === 'video')
          if (videoSender) await videoSender.replaceTrack(videoTrack)
          else connection.addTrack(videoTrack, stream)

          const audioTrack = stream.getAudioTracks()[0]
          if (audioTrack) {
            const currentSender = screenAudioSendersRef.current.get(peerId)
            if (currentSender) await currentSender.replaceTrack(audioTrack)
            else screenAudioSendersRef.current.set(peerId, connection.addTrack(audioTrack, stream))
          }
        } catch (reason) {
          setError(reason instanceof Error ? `Screen sharing started but could not update a participant: ${reason.message}` : 'Screen sharing started but could not update a participant.')
        }
      }

      if (audioRequestUnavailable) {
        setNotice('Screen sharing started without system audio because the browser did not support that audio request.')
      } else if (stream.getAudioTracks().length === 0 && includeSystemAudio) {
        setNotice('Screen sharing started, but this browser or selected source did not provide system audio.')
      } else if (stream.getAudioTracks().length > 0) {
        setNotice('Screen and system audio are being shared. Capture depends on your browser and selected source.')
      } else {
        setNotice('Screen sharing started without system audio.')
      }
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === 'NotAllowedError') {
        setNotice('Screen sharing was cancelled.')
        return
      }
      setError(reason instanceof Error ? `Could not share the screen: ${reason.message}` : 'Could not share the screen.')
    }
  }

  const selectYouTubeVideo = (selectedVideoId: string) => {
    youtubeSearchControllerRef.current?.abort()
    youtubeSearchControllerRef.current = undefined
    setSearchingYouTube(false)
    setError('')
    setNotice('')
    applyYouTubeCommand({ videoId: selectedVideoId, action: 'load' })
    broadcastYouTube({ videoId: selectedVideoId, action: 'load' })
    setYoutubeQuery('')
    setYoutubeResults([])
    setYoutubeNextPageToken('')
    setYoutubeSearchMessage('')
  }

  const fetchYouTubeVideos = async (query: string, pageToken?: string) => {
    setError('')
    youtubeSearchControllerRef.current?.abort()
    const controller = new AbortController()
    youtubeSearchControllerRef.current = controller
    setSearchingYouTube(true)
    try {
      const params = new URLSearchParams({ q: query })
      if (pageToken) params.set('pageToken', pageToken)
      const response = await fetch(`/api/youtube/search?${params}`, { signal: controller.signal })
      const body = await response.json() as {
        items?: YouTubeSearchResult[]
        nextPageToken?: string
        error?: string
      }
      if (!response.ok) throw new Error(body.error ?? 'YouTube search failed.')
      const items = body.items
      if (!Array.isArray(items)) throw new Error('YouTube search returned an invalid response.')
      setYoutubeResults((current) => pageToken ? [...current, ...items] : items)
      setYoutubeNextPageToken(body.nextPageToken ?? '')
      setYoutubeSearchMessage(items.length === 0
        ? pageToken ? 'No more videos found.' : 'No videos found. Try another search.'
        : '')
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === 'AbortError') return
      if (!pageToken) setYoutubeResults([])
      setError(reason instanceof Error ? reason.message : 'Could not search YouTube. Please try again.')
    } finally {
      if (youtubeSearchControllerRef.current === controller) {
        youtubeSearchControllerRef.current = undefined
        setSearchingYouTube(false)
      }
    }
  }

  const searchYouTubeVideos = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const query = youtubeQuery.trim()
    const parsedId = parseYouTubeVideoId(query)
    if (parsedId) {
      selectYouTubeVideo(parsedId)
      return
    }

    if (!query) {
      setError('Enter a search term to find YouTube videos.')
      return
    }

    setYoutubeResults([])
    setYoutubeNextPageToken('')
    setYoutubeSearchMessage('')
    void fetchYouTubeVideos(query)
  }

  const loadMoreYouTubeVideos = () => {
    if (youtubeNextPageToken && youtubeQuery.trim()) {
      void fetchYouTubeVideos(youtubeQuery.trim(), youtubeNextPageToken)
    }
  }

  const copyInvite = async () => {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/?room=${encodeURIComponent(room?.id ?? '')}`)
      setCopyLabel('Copied!')
      window.setTimeout(() => setCopyLabel('Copy invite'), 1800)
    } catch {
      setError('Could not copy the invite link. Copy the room code instead.')
    }
  }

  if (!room) {
    return (
      <main className="landing">
        <header className="topbar">
          <a className="brand" href="/" aria-label="Meetspace home"><span className="brand-mark">m</span>meetspace</a>
          <div className="topbar-note"><span className="status-dot" /> A little more together</div>
        </header>
        <section className="hero">
          <div className="hero-copy">
            <div className="eyebrow"><span className="eyebrow-line" /> YOUR ROOM IS READY</div>
            <h1>Good conversations<br />start <em>here.</em></h1>
            <p className="hero-description">A quiet place to meet, share a screen, and listen together — wherever you are.</p>
            <form className="join-card" onSubmit={(event) => void enterRoom(event)}>
              <label htmlFor="display-name">Your name</label>
              <input id="display-name" autoComplete="name" placeholder="How should we call you?" value={name} onChange={(event) => setName(event.target.value)} />
              <label htmlFor="room-code">Room code <span className="optional">optional</span></label>
              <input id="room-code" placeholder="Enter a code or leave blank" value={roomInput} onChange={(event) => setRoomInput(event.target.value)} />
              <button className="primary-button join-button" type="submit">{roomInput.trim() ? 'Join this room' : 'Start a room'} <span aria-hidden="true">↗</span></button>
              <div className="join-divider"><span /> or join a room <span /></div>
              <button className="text-button" type="button" onClick={() => document.getElementById('room-code')?.focus()}>Enter a room code above <span aria-hidden="true">↓</span></button>
            </form>
            {error && <p className="error-message" role="alert">{error}</p>}
            <div className="trust-row"><span className="lock-icon">⌑</span> Your conversations stay between you.</div>
          </div>
          <div className="hero-visual" aria-hidden="true">
            <div className="orbit orbit-one" /><div className="orbit orbit-two" />
            <div className="sun-glow" />
            <div className="visual-caption"><span className="caption-dot" /> A good place to catch up</div>
            <div className="floating-card card-one"><span className="tiny-avatar avatar-amber">J</span><span>Jamie joined</span><span className="card-spark">✳</span></div>
            <div className="floating-card card-two"><span className="music-note">♫</span><span>now playing together</span><span className="sound-bars"><i /><i /><i /><i /></span></div>
            <div className="visual-center">
              <div className="plant plant-left"><i /><i /><i /><b /></div>
              <div className="window-frame"><div className="window-sky"><span className="window-sun" /><span className="hill hill-back" /><span className="hill hill-front" /></div><div className="window-sill" /></div>
              <div className="plant plant-right"><i /><i /><i /><i /><b /></div>
              <div className="center-table"><div className="table-top" /><div className="table-leg" /></div>
              <div className="sofa"><div className="sofa-back" /><div className="sofa-seat" /><div className="sofa-arm arm-left" /><div className="sofa-arm arm-right" /><div className="sofa-leg leg-left" /><div className="sofa-leg leg-right" /><div className="cushion" /></div>
              <div className="person person-left"><div className="hair hair-left" /><div className="head head-left" /><div className="body body-left" /><div className="arm arm-left-person" /></div>
              <div className="person person-right"><div className="hair hair-right" /><div className="head head-right" /><div className="body body-right" /><div className="arm arm-right-person" /></div>
              <div className="plant plant-floor"><i /><i /><i /><b /></div>
            </div>
            <div className="visual-note">A room of your own <span>✳</span></div>
          </div>
        </section>
        <footer className="landing-footer"><span>MADE FOR THE MOMENTS IN BETWEEN</span><span>{localTime} · YOUR LOCAL TIME</span></footer>
      </main>
    )
  }

  const participants = [{ id: clientIdRef.current || 'you', name: room.displayName, stream: localStream }, ...remoteParticipants]
  return (
    <main className="meeting-page">
      <header className="meeting-topbar">
        <a className="brand" href="/" onClick={(event) => { event.preventDefault(); leaveRoom() }}><span className="brand-mark">m</span>meetspace</a>
        <div className="meeting-room-label"><span className="room-spark">✳</span><span>ROOM</span><strong>{room.id}</strong></div>
        <div className="meeting-top-actions">
          <span className={`connection-indicator ${connection}`}><i />{connection === 'connected' ? 'Connected' : connection === 'connecting' ? 'Connecting' : 'Disconnected'}</span>
          <button className="invite-button" onClick={() => void copyInvite()}>{copyLabel} <span aria-hidden="true">↗</span></button>
        </div>
      </header>

      <div className="meeting-content">
        <section className="stage-panel">
          <div className={`video-grid ${participants.length > 1 ? 'multi-video' : ''}`}>
            {participants.map((participant) => (
              <MediaTile key={participant.id} name={participant.name} stream={participant.id === (clientIdRef.current || 'you') && sharingScreen ? displayStream : participant.stream} local={participant.id === (clientIdRef.current || 'you')} cameraOff={participant.id === (clientIdRef.current || 'you') && !cameraEnabled && !sharingScreen} />
            ))}
            {participants.length === 1 && <div className="empty-participant"><div className="empty-icon">✳</div><strong>Your room, your pace.</strong><span>Share the invite when you&apos;re ready.</span></div>}
          </div>
          <div className="stage-footer">
            <div className="meeting-clock"><span className="clock-mark">◷</span>{localTime}<span className="clock-separator">·</span><span>{participants.length} here</span></div>
            <div className="meeting-controls">
              <button className={`control-button ${!microphoneEnabled ? 'is-off' : ''}`} onClick={toggleMicrophone} title={microphoneEnabled ? 'Turn microphone off' : 'Turn microphone on'}><span>{microphoneEnabled ? '♩' : '♩̸'}</span></button>
              <button className={`control-button ${!cameraEnabled ? 'is-off' : ''}`} onClick={toggleCamera} title={cameraEnabled ? 'Turn camera off' : 'Turn camera on'}><span>{cameraEnabled ? '▣' : '▧'}</span></button>
              <button className={`control-button screen-button ${sharingScreen ? 'is-sharing' : ''}`} onClick={() => void toggleScreenShare()} title={sharingScreen ? 'Stop sharing' : 'Share screen'}><span>▤</span><span className="control-label">{sharingScreen ? 'Stop sharing' : 'Share screen'}</span></button>
              <button className="control-button leave-button" onClick={leaveRoom} title="Leave room"><span>↗</span><span className="control-label">Leave</span></button>
            </div>
            <div className="system-audio-toggle">
              <label><input type="checkbox" checked={includeSystemAudio} disabled={sharingScreen} onChange={(event) => setIncludeSystemAudio(event.target.checked)} /> Include system audio</label>
              <span>When supported by your browser and selected source</span>
            </div>
          </div>
        </section>

        <aside className="listen-panel">
          <div className="listen-heading"><div><div className="eyebrow"><span className="eyebrow-line" /> LISTEN TOGETHER</div><h2>A shared little<br /><em>soundtrack.</em></h2></div><div className="listen-icon">♫</div></div>
          <p className="listen-description">Search YouTube and choose a video to play together.</p>
          <form className="youtube-form" onSubmit={searchYouTubeVideos}>
            <input aria-label="Search YouTube videos" placeholder="Search videos or paste a link" value={youtubeQuery} onChange={(event) => setYoutubeQuery(event.target.value)} />
            <button type="submit" aria-label="Search YouTube" disabled={searchingYouTube}>{searchingYouTube ? '…' : '⌕'}</button>
          </form>
          {youtubeResults.length > 0 && (
            <div className="youtube-results" aria-label="YouTube search results">
              {youtubeResults.map((result) => (
                <button className="youtube-result" type="button" key={result.videoId} onClick={() => selectYouTubeVideo(result.videoId)}>
                  <img src={result.thumbnail} alt="" loading="lazy" />
                  <span><strong>{result.title}</strong><small>{result.channelTitle}</small></span>
                </button>
              ))}
            </div>
          )}
          {youtubeNextPageToken && (
            <button className="youtube-more" type="button" onClick={loadMoreYouTubeVideos} disabled={searchingYouTube}>
              {searchingYouTube ? 'Searching…' : 'Show more videos'}
            </button>
          )}
          {youtubeSearchMessage && <p className="youtube-search-message" role="status">{youtubeSearchMessage}</p>}
          {videoId ? (
            <div className="youtube-player-wrap"><div className="youtube-player" ref={youtubeContainerRef} /><span className="player-caption">PLAYBACK SHARED WITH THE ROOM</span></div>
          ) : (
            <div className="player-placeholder"><div className="record-art"><span>♫</span><i /><b /></div><div className="player-placeholder-copy"><strong>Nothing playing just yet</strong><span>Drop in a link to set the mood.</span></div><span className="waveform"><i /><i /><i /><i /><i /><i /><i /></span></div>
          )}
          <div className="youtube-note"><span>ⓘ</span><span>Play, pause, and seek are shared with everyone. Each person has an official YouTube player, so browser and YouTube restrictions may affect playback.</span></div>
          <div className="room-details"><span className="room-details-label">IN THIS ROOM</span><div className="participant-stack">{participants.slice(0, 4).map((participant, index) => <span key={participant.id} className={`stack-avatar stack-${index}`}>{participant.name.slice(0, 1).toUpperCase()}</span>)}<span className="participant-count">{participants.length} {participants.length === 1 ? 'person' : 'people'}</span></div></div>
        </aside>
      </div>
      {(error || notice) && <div className={`toast ${error ? 'toast-error' : ''}`} role={error ? 'alert' : 'status'}><span>{error ? '!' : '✓'}</span><div>{error || notice}</div><button onClick={() => { setError(''); setNotice('') }} aria-label="Dismiss message">×</button></div>}
    </main>
  )
}
