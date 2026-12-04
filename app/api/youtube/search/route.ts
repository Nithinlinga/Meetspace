export const runtime = 'nodejs'

type YouTubeSearchResult = {
  videoId: string
  title: string
  channelTitle: string
  thumbnail: string
}

export async function GET(request: Request) {
  const requestUrl = new URL(request.url)
  const query = requestUrl.searchParams.get('q')?.trim()
  if (!query || query.length > 100) {
    return Response.json({ error: 'Enter a YouTube search query of 1 to 100 characters.' }, { status: 400 })
  }

  const pageToken = requestUrl.searchParams.get('pageToken')
  if (pageToken && (pageToken.length > 512 || /[\u0000-\u001f]/.test(pageToken))) {
    return Response.json({ error: 'Invalid YouTube search page token.' }, { status: 400 })
  }

  const apiKey = process.env.YOUTUBE_API_KEY
  if (!apiKey) {
    return Response.json(
      { error: 'YouTube search is not configured. Set YOUTUBE_API_KEY in the deployment environment.' },
      { status: 503 },
    )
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
      return Response.json({ error: 'YouTube search failed. Check the API key and try again.' }, { status: 502 })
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

    return Response.json({
      items: results,
      nextPageToken: typeof body.nextPageToken === 'string' ? body.nextPageToken : undefined,
    })
  } catch (reason) {
    console.error('YouTube search request failed.', reason)
    return Response.json({ error: 'Could not reach YouTube search. Please try again.' }, { status: 502 })
  }
}
