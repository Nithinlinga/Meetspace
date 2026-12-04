import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { config } from 'dotenv'
import { WebSocket, WebSocketServer } from 'ws'

config({ path: fileURLToPath(new URL('.env', import.meta.url)) })

type ClientMessage =
  | { type: 'join'; roomId: string; name: string }
  | { type: 'signal'; target: string; payload: unknown }
  | { type: 'youtube'; payload: unknown }

type Client = WebSocket & { id: string; roomId?: string; name?: string }
type YouTubeRoomState = { videoId: string; time: number; isPlaying: boolean; updatedAt: number }
type YouTubeSearchResult = {
  videoId: string
  title: string
  channelTitle: string
  thumbnail: string
}

const port = Number(process.env.SIGNAL_PORT ?? process.env.PORT ?? 3001)
const allowedWebOrigins = new Set(
  (process.env.WEB_ORIGIN ?? '').split(',').map((origin) => origin.trim()).filter(Boolean),
)

function respondJson(response: import('node:http').ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

function configureApiCors(request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) {
  const origin = request.headers.origin
  if (!origin) return true
  const allowed = allowedWebOrigins.size > 0
    ? allowedWebOrigins.has(origin)
    : process.env.NODE_ENV !== 'production'
  if (!allowed) {
    respondJson(response, 403, { error: 'This web origin is not allowed to use the signaling service.' })
    return false
  }
  response.setHeader('access-control-allow-origin', allowedWebOrigins.size > 0 ? origin : '*')
  if (allowedWebOrigins.size > 0) response.setHeader('vary', 'Origin')
  response.setHeader('access-control-allow-methods', 'GET, OPTIONS')
  response.setHeader('access-control-allow-headers', 'Content-Type')
  return true
}

const httpServer = createServer(async (request, response) => {
  if (request.url === '/health') {
    respondJson(response, 200, { status: 'ok' })
    return
  }
  const requestUrl = new URL(request.url ?? '/', 'http://localhost')
  if (requestUrl.pathname === '/api/youtube/search') {
    if (!configureApiCors(request, response)) return
    if (request.method === 'OPTIONS') {
      response.writeHead(204)
      response.end()
      return
    }
    if (request.method !== 'GET') {
      response.setHeader('allow', 'GET')
      respondJson(response, 405, { error: 'Method not allowed.' })
      return
    }

    const query = requestUrl.searchParams.get('q')?.trim()
    if (!query || query.length > 100) {
      respondJson(response, 400, { error: 'Enter a YouTube search query of 1 to 100 characters.' })
      return
    }
    const pageToken = requestUrl.searchParams.get('pageToken')
    if (pageToken && (pageToken.length > 512 || /[\u0000-\u001f]/.test(pageToken))) {
      respondJson(response, 400, { error: 'Invalid YouTube search page token.' })
      return
    }

    const apiKey = process.env.YOUTUBE_API_KEY
    if (!apiKey) {
      respondJson(response, 503, { error: 'YouTube search is not configured. Set YOUTUBE_API_KEY on the signaling server.' })
      return
    }

    const youtubeUrl = new URL('https://www.googleapis.com/youtube/v3/search')
    youtubeUrl.search = new URLSearchParams({
      key: apiKey,
      part: 'snippet',
      type: 'video',
      maxResults: '10',
      q: query,
      safeSearch: 'moderate',
      fields: 'items(id/videoId,snippet(title,channelTitle,thumbnails(default,medium)))',
      ...(pageToken ? { pageToken } : {}),
    }).toString()

    try {
      const youtubeResponse = await fetch(youtubeUrl)
      if (!youtubeResponse.ok) {
        console.error(`YouTube search API returned HTTP ${youtubeResponse.status}.`)
        respondJson(response, 502, { error: 'YouTube search failed. Check the API key and try again.' })
        return
      }

      const body = await youtubeResponse.json() as { items?: unknown; nextPageToken?: unknown }
      const items = Array.isArray(body.items) ? body.items : []
      const results = items.flatMap((item): YouTubeSearchResult[] => {
        if (typeof item !== 'object' || item === null) return []
        const record = item as Record<string, unknown>
        const id = record.id as Record<string, unknown> | undefined
        const snippet = record.snippet as Record<string, unknown> | undefined
        const thumbnails = snippet?.thumbnails as Record<string, unknown> | undefined
        const medium = thumbnails?.medium as Record<string, unknown> | undefined
        const fallback = thumbnails?.default as Record<string, unknown> | undefined
        const videoId = id?.videoId
        const title = snippet?.title
        const channelTitle = snippet?.channelTitle
        const thumbnail = medium?.url ?? fallback?.url
        if (
          typeof videoId !== 'string' ||
          typeof title !== 'string' ||
          typeof channelTitle !== 'string' ||
          typeof thumbnail !== 'string'
        ) return []
        return [{ videoId, title, channelTitle, thumbnail }]
      })
      respondJson(response, 200, {
        items: results,
        nextPageToken: typeof body.nextPageToken === 'string' ? body.nextPageToken : undefined,
      })
    } catch (reason) {
      console.error('YouTube search request failed.', reason)
      respondJson(response, 502, { error: 'Could not reach YouTube search. Please try again.' })
    }
    return
  }
  response.writeHead(404)
  response.end()
})
const webSocketServer = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
const clients = new Map<string, Client>()
const rooms = new Map<string, Set<string>>()
const roomYouTubeStates = new Map<string, YouTubeRoomState>()

function send(client: Client, message: unknown) {
  if (client.readyState === WebSocket.OPEN) {
    client.send(JSON.stringify(message))
  }
}

function leaveRoom(client: Client) {
  if (!client.roomId) return

  const room = rooms.get(client.roomId)
  room?.delete(client.id)
  if (room?.size === 0) {
    rooms.delete(client.roomId)
    roomYouTubeStates.delete(client.roomId)
  }

  for (const peerId of room ?? []) {
    const peer = clients.get(peerId)
    if (peer) send(peer, { type: 'peer-left', peerId: client.id })
  }
  client.roomId = undefined
}

webSocketServer.on('connection', (socket) => {
  const client = socket as Client
  client.id = randomUUID()
  clients.set(client.id, client)
  send(client, { type: 'connected', clientId: client.id })

  client.on('message', (raw) => {
    let message: ClientMessage
    try {
      const parsed: unknown = JSON.parse(raw.toString())
      if (typeof parsed !== 'object' || parsed === null || !('type' in parsed)) {
        send(client, { type: 'error', message: 'Invalid message format.' })
        return
      }
      message = parsed as ClientMessage
    } catch {
      send(client, { type: 'error', message: 'Invalid message format.' })
      return
    }

    if (message.type === 'join') {
      if (typeof message.roomId !== 'string' || typeof message.name !== 'string') {
        send(client, { type: 'error', message: 'A room and display name are required.' })
        return
      }

      const roomId = message.roomId.trim().slice(0, 80)
      const name = message.name.trim().slice(0, 40)
      if (!roomId || !name) {
        send(client, { type: 'error', message: 'A room and display name are required.' })
        return
      }

      leaveRoom(client)
      const room = rooms.get(roomId) ?? new Set<string>()
      const peerIds = [...room]
      room.add(client.id)
      rooms.set(roomId, room)
      client.roomId = roomId
      client.name = name
      send(client, {
        type: 'room-joined',
        clientId: client.id,
        peers: peerIds.map((id) => ({ id, name: clients.get(id)?.name ?? 'Guest' })),
        youtubeState: roomYouTubeStates.get(roomId),
      })
      for (const peerId of peerIds) {
        const peer = clients.get(peerId)
        if (peer) send(peer, { type: 'peer-joined', peer: { id: client.id, name } })
      }
      return
    }

    if (message.type === 'signal') {
      const target = clients.get(message.target)
      if (!client.roomId || target?.roomId !== client.roomId) return
      send(target, { type: 'signal', from: client.id, payload: message.payload })
      return
    }

    if (message.type === 'youtube') {
      if (!client.roomId) return
      const payload = message.payload as { videoId?: unknown; action?: unknown; time?: unknown } | null
      if (
        !payload ||
        typeof payload.videoId !== 'string' ||
        !/^[\w-]{11}$/.test(payload.videoId) ||
        !['load', 'play', 'pause', 'seek'].includes(String(payload.action)) ||
        (payload.time !== undefined && (typeof payload.time !== 'number' || !Number.isFinite(payload.time) || payload.time < 0))
      ) {
        send(client, { type: 'error', message: 'Invalid YouTube playback command.' })
        return
      }
      const command = payload as { videoId: string; action: 'load' | 'play' | 'pause' | 'seek'; time?: number }
      const now = Date.now()
      const previousState = roomYouTubeStates.get(client.roomId)
      const sameVideo = previousState?.videoId === command.videoId
      const previousTime = previousState
        ? previousState.time + (previousState.isPlaying ? Math.max(0, now - previousState.updatedAt) / 1000 : 0)
        : 0
      const time = command.action === 'load'
        ? command.time ?? 0
        : command.time ?? (sameVideo ? previousTime : 0)
      roomYouTubeStates.set(client.roomId, {
        videoId: command.videoId,
        time,
        isPlaying: command.action === 'play' || (
          command.action === 'seek' && sameVideo && (previousState?.isPlaying ?? false)
        ),
        updatedAt: now,
      })
      for (const peerId of rooms.get(client.roomId) ?? []) {
        if (peerId === client.id) continue
        const peer = clients.get(peerId)
        if (peer) send(peer, { type: 'youtube', from: client.id, payload })
      }
    }
  })

  client.on('close', () => {
    leaveRoom(client)
    clients.delete(client.id)
  })
})

httpServer.on('upgrade', (request, socket, head) => {
  if (request.url !== '/signal') {
    socket.destroy()
    return
  }
  const origin = request.headers.origin
  if (
    origin &&
    (allowedWebOrigins.size > 0
      ? !allowedWebOrigins.has(origin)
      : process.env.NODE_ENV === 'production')
  ) {
    socket.destroy()
    return
  }
  webSocketServer.handleUpgrade(request, socket, head, (client) => {
    webSocketServer.emit('connection', client, request)
  })
})

httpServer.listen(port, () => {
  console.log(`Signaling server listening on http://localhost:${port}`)
})
