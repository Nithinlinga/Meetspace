import {
  upgradeWebSocket,
  type WebSocket,
  type WebSocketData,
} from '@vercel/functions'
import Redis from 'ioredis'

export const runtime = 'nodejs'

type ClientMessage =
  | { type: 'join'; roomId: string; name: string }
  | { type: 'signal'; target: string; payload: unknown }
  | { type: 'youtube'; payload: unknown }

type Participant = { id: string; name: string }
type YouTubeRoomState = { videoId: string; time: number; isPlaying: boolean; updatedAt: number }
type YouTubeCommand = { videoId: string; action: 'load' | 'play' | 'pause' | 'seek'; time?: number }
type Client = WebSocket & {
  id: string
  roomId?: string
  name?: string
  queue: Promise<void>
  closed: boolean
  cleanup?: Promise<void>
}

type RelayEvent =
  | { type: 'peer-joined'; roomId: string; from: string; peer: Participant }
  | { type: 'peer-left'; roomId: string; from: string; peerId: string }
  | { type: 'signal'; roomId: string; from: string; target: string; payload: unknown }
  | { type: 'youtube'; roomId: string; from: string; payload: YouTubeCommand }

type RedisRuntime = {
  publisher: Redis
  subscriber: Redis
  ready: Promise<void>
}

const eventChannel = 'meetspace:events'
const clients = new Map<string, Client>()
let redisRuntime: RedisRuntime | undefined

function membersKey(roomId: string) {
  return `meetspace:room:${roomId}:members`
}

function youtubeStateKey(roomId: string) {
  return `meetspace:room:${roomId}:youtube`
}

function send(client: Client, message: unknown) {
  if (client.readyState === 1) client.send(JSON.stringify(message))
}

function dispatch(event: RelayEvent) {
  if (event.type === 'signal') {
    const target = clients.get(event.target)
    if (target?.roomId === event.roomId) {
      send(target, { type: 'signal', from: event.from, payload: event.payload })
    }
    return
  }

  for (const client of clients.values()) {
    if (client.roomId !== event.roomId || client.id === event.from) continue
    if (event.type === 'peer-joined') send(client, { type: 'peer-joined', peer: event.peer })
    if (event.type === 'peer-left') send(client, { type: 'peer-left', peerId: event.peerId })
    if (event.type === 'youtube') send(client, { type: 'youtube', from: event.from, payload: event.payload })
  }
}

function createRedisRuntime(): RedisRuntime {
  const url = process.env.REDIS_URL
  if (!url) {
    throw new Error('Signaling is not configured. Add a Redis integration that provides REDIS_URL in Vercel.')
  }

  const publisher = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 3 })
  const subscriber = publisher.duplicate({ lazyConnect: true, maxRetriesPerRequest: null })
  publisher.on('error', (reason) => console.error('Signaling Redis publisher error.', reason))
  subscriber.on('error', (reason) => console.error('Signaling Redis subscriber error.', reason))
  subscriber.on('message', (_channel, rawMessage) => {
    try {
      dispatch(JSON.parse(rawMessage) as RelayEvent)
    } catch (reason) {
      console.error('Could not process a signaling Redis event.', reason)
    }
  })

  const runtime: RedisRuntime = {
    publisher,
    subscriber,
    ready: Promise.all([publisher.connect(), subscriber.connect()])
      .then(() => subscriber.subscribe(eventChannel))
      .then(() => undefined),
  }
  return runtime
}

async function getRedis() {
  const runtime = redisRuntime ?? (redisRuntime = createRedisRuntime())
  try {
    await runtime.ready
  } catch (reason) {
    if (redisRuntime === runtime) redisRuntime = undefined
    runtime.publisher.disconnect()
    runtime.subscriber.disconnect()
    throw reason
  }
  return runtime.publisher
}

async function publish(event: RelayEvent) {
  const redis = await getRedis()
  await redis.publish(eventChannel, JSON.stringify(event))
}

async function leaveRoom(client: Client) {
  const roomId = client.roomId
  if (!roomId) return

  const redis = await getRedis()
  const removed = await redis.eval(
    "local removed = redis.call('HDEL', KEYS[1], ARGV[1]); if redis.call('HLEN', KEYS[1]) == 0 then redis.call('DEL', KEYS[1], KEYS[2]) end; return removed",
    2,
    membersKey(roomId),
    youtubeStateKey(roomId),
    client.id,
  )
  client.roomId = undefined
  if (Number(removed) > 0) {
    await publish({ type: 'peer-left', roomId, from: client.id, peerId: client.id })
  }
}

async function joinRoom(client: Client, roomIdValue: string, nameValue: string) {
  const roomId = roomIdValue.trim().slice(0, 80)
  const name = nameValue.trim().slice(0, 40)
  if (!roomId || !name) {
    send(client, { type: 'error', message: 'A room and display name are required.' })
    return
  }

  await leaveRoom(client)
  const redis = await getRedis()
  const roomKey = membersKey(roomId)
  const existingMembers = await redis.hgetall(roomKey)
  await redis.hset(roomKey, client.id, name)
  client.roomId = roomId
  client.name = name

  const rawYouTubeState = await redis.get(youtubeStateKey(roomId))
  let youtubeState: YouTubeRoomState | undefined
  if (rawYouTubeState) {
    try {
      youtubeState = JSON.parse(rawYouTubeState) as YouTubeRoomState
    } catch (reason) {
      console.error(`Could not read YouTube state for room ${roomId}.`, reason)
    }
  }

  send(client, {
    type: 'room-joined',
    clientId: client.id,
    peers: Object.entries(existingMembers).map(([id, peerName]) => ({ id, name: peerName })),
    youtubeState,
  })
  await publish({
    type: 'peer-joined',
    roomId,
    from: client.id,
    peer: { id: client.id, name },
  })
}

function isYouTubeCommand(value: unknown): value is YouTubeCommand {
  if (typeof value !== 'object' || value === null) return false
  const command = value as Record<string, unknown>
  return typeof command.videoId === 'string' &&
    /^[\w-]{11}$/.test(command.videoId) &&
    ['load', 'play', 'pause', 'seek'].includes(String(command.action)) &&
    (command.time === undefined || (
      typeof command.time === 'number' && Number.isFinite(command.time) && command.time >= 0
    ))
}

async function handleMessage(client: Client, message: ClientMessage) {
  if (message.type === 'join') {
    if (typeof message.roomId !== 'string' || typeof message.name !== 'string') {
      send(client, { type: 'error', message: 'A room and display name are required.' })
      return
    }
    await joinRoom(client, message.roomId, message.name)
    return
  }

  if (message.type === 'signal') {
    const roomId = client.roomId
    if (!roomId || typeof message.target !== 'string') return
    const redis = await getRedis()
    if (await redis.hexists(membersKey(roomId), message.target)) {
      await publish({
        type: 'signal',
        roomId,
        from: client.id,
        target: message.target,
        payload: message.payload,
      })
    }
    return
  }

  if (message.type === 'youtube') {
    const roomId = client.roomId
    if (!roomId) return
    if (!isYouTubeCommand(message.payload)) {
      send(client, { type: 'error', message: 'Invalid YouTube playback command.' })
      return
    }

    const redis = await getRedis()
    const previousRaw = await redis.get(youtubeStateKey(roomId))
    const previousState = previousRaw ? JSON.parse(previousRaw) as YouTubeRoomState : undefined
    const now = Date.now()
    const sameVideo = previousState?.videoId === message.payload.videoId
    const previousTime = previousState
      ? previousState.time + (previousState.isPlaying ? Math.max(0, now - previousState.updatedAt) / 1000 : 0)
      : 0
    const time = message.payload.action === 'load'
      ? message.payload.time ?? 0
      : message.payload.time ?? (sameVideo ? previousTime : 0)
    const youtubeState: YouTubeRoomState = {
      videoId: message.payload.videoId,
      time,
      isPlaying: message.payload.action === 'play' || (
        message.payload.action === 'seek' && sameVideo && (previousState?.isPlaying ?? false)
      ),
      updatedAt: now,
    }
    await redis.set(youtubeStateKey(roomId), JSON.stringify(youtubeState))
    await publish({ type: 'youtube', roomId, from: client.id, payload: message.payload })
  }
}

function parseClientMessage(data: WebSocketData): ClientMessage | undefined {
  const text = Array.isArray(data)
    ? Buffer.concat(data).toString('utf8')
    : Buffer.isBuffer(data)
      ? data.toString('utf8')
      : Buffer.from(data).toString('utf8')
  const parsed: unknown = JSON.parse(text)
  if (typeof parsed !== 'object' || parsed === null || !('type' in parsed)) return undefined
  const type = parsed.type
  if (type !== 'join' && type !== 'signal' && type !== 'youtube') return undefined
  return parsed as ClientMessage
}

export function GET() {
  return upgradeWebSocket((socket) => {
    const client = Object.assign(socket, {
      id: crypto.randomUUID(),
      queue: Promise.resolve(),
      closed: false,
    }) as Client
    clients.set(client.id, client)
    send(client, { type: 'connected', clientId: client.id })

    socket.on('message', (data: WebSocketData) => {
      client.queue = client.queue.then(async () => {
        if (client.closed) return
        let message: ClientMessage | undefined
        try {
          message = parseClientMessage(data)
        } catch {
          send(client, { type: 'error', message: 'Invalid message format.' })
          return
        }
        if (!message) {
          send(client, { type: 'error', message: 'Invalid message format.' })
          return
        }
        await handleMessage(client, message)
      }).catch((reason: unknown) => {
        console.error('Signaling request failed.', reason)
        send(client, { type: 'error', message: 'The meeting server could not process your request.' })
        socket.close(1011, 'Signaling server error')
      })
    })

    const cleanup = () => {
      if (client.closed) return
      client.closed = true
      clients.delete(client.id)
      client.cleanup = client.queue
        .then(() => leaveRoom(client))
        .catch((reason: unknown) => console.error('Could not clean up a signaling client.', reason))
    }
    socket.on('close', cleanup)
    socket.on('error', cleanup)
  }, { maxPayload: 1024 * 1024 })
}
