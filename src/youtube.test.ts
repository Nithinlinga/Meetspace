import assert from 'node:assert/strict'
import test from 'node:test'
import { parseYouTubeVideoId } from './youtube'

test('parses YouTube watch, short, and embed URLs', () => {
  assert.equal(parseYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30'), 'dQw4w9WgXcQ')
  assert.equal(parseYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ'), 'dQw4w9WgXcQ')
  assert.equal(parseYouTubeVideoId('https://youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ')
  assert.equal(parseYouTubeVideoId('https://youtube.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ')
})

test('rejects malformed or non-YouTube URLs', () => {
  assert.equal(parseYouTubeVideoId('not a url'), null)
  assert.equal(parseYouTubeVideoId('https://example.com/watch?v=dQw4w9WgXcQ'), null)
  assert.equal(parseYouTubeVideoId('https://youtube.com/watch?v=short'), null)
})
