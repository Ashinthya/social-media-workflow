// Talks to Buffer, which publishes to Facebook, Instagram and LinkedIn for us.
// Docs: https://developers.buffer.com

const SERVICES = ['facebook', 'instagram', 'linkedin']

const POST_METADATA = {
  facebook: { facebook: { type: 'post' } },
  instagram: { instagram: { type: 'post', shouldShareToFeed: true } },
}

export class BufferError extends Error {
  /** `maybeDone`: the request may have gone through even though we saw an error. */
  constructor(message, { maybeDone = false, retryAfter } = {}) {
    super(message)
    this.name = 'BufferError'
    this.maybeDone = maybeDone
    this.retryAfter = retryAfter
  }
}

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export function createBuffer({
  getKey,
  apiUrl = 'https://api.buffer.com',
  uploadUrl = 'https://uploads.buffer.com/uploads',
  sleep = defaultSleep,
}) {
  async function send(url, options, timeout) {
    const key = getKey()
    if (!key) throw new BufferError('Buffer key is missing. Add it on the setup page.')
    let res
    try {
      res = await fetch(url, {
        ...options,
        headers: { ...options.headers, Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(timeout),
      })
    } catch (err) {
      const reason = err.name === 'TimeoutError' ? 'it took too long to answer' : 'check the internet connection'
      throw new BufferError(`Could not reach Buffer (${reason}).`, { maybeDone: true })
    }
    const body = await res.text().catch(() => '')
    if (res.status === 401) throw new BufferError('Buffer rejected the key. Create a new key and save it on the setup page.')
    if (res.status === 429) {
      throw new BufferError('Buffer request limit reached. Try again later.', {
        retryAfter: Number(res.headers.get('retry-after')) || 15,
      })
    }
    if (res.status >= 500) throw new BufferError(`Buffer had a server problem (${res.status}).`, { maybeDone: true })
    return { res, body }
  }

  /** Retries requests that are safe to repeat. */
  async function repeatable(fn, tries = 3) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn()
      } catch (err) {
        const wait = err.retryAfter ?? (err.maybeDone ? attempt * 2 : null)
        if (attempt >= tries || wait === null || wait > 60) throw err
        await sleep(wait * 1000)
      }
    }
  }

  async function graphql(query, variables) {
    const { res, body } = await send(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    }, 30_000)

    let json
    try {
      json = JSON.parse(body)
    } catch {
      throw new BufferError(`Buffer sent an unreadable answer (${res.status}).`, { maybeDone: res.ok })
    }
    if (json.errors?.length) {
      const { message, extensions } = json.errors[0]
      const code = extensions?.code
      if (code === 'UNAUTHORIZED') throw new BufferError('Buffer rejected the key. Create a new key and save it on the setup page.')
      if (code === 'RATE_LIMIT_EXCEEDED') throw new BufferError('Buffer request limit reached. Try again later.', { retryAfter: 15 })
      throw new BufferError(`Buffer: ${message}`, { maybeDone: code === 'UNEXPECTED' })
    }
    if (!json.data) throw new BufferError(`Buffer sent an empty answer (${res.status}).`, { maybeDone: res.ok })
    return json.data
  }

  /** All Facebook, Instagram and LinkedIn accounts connected to this Buffer account. */
  async function listChannels() {
    const { account } = await repeatable(() => graphql('query { account { organizations { id } } }'))
    const lists = await Promise.all(account.organizations.map(async ({ id }) => {
      const { channels } = await repeatable(() => graphql(
        `query ($id: OrganizationId!) {
          channels(input: { organizationId: $id }) { id name displayName service type isDisconnected isLocked }
        }`, { id }))
      return channels.map(c => ({ ...c, organizationId: id }))
    }))
    return lists.flat().filter(c => SERVICES.includes(c.service)).map(c => ({
      id: c.id,
      organizationId: c.organizationId,
      service: c.service,
      name: c.displayName || c.name,
      problem: channelProblem(c),
    }))
  }

  function channelProblem(c) {
    if (c.isDisconnected) return 'Disconnected. Reconnect it in Buffer.'
    if (c.isLocked) return 'Locked. The free plan allows 3 channels, so remove one in Buffer.'
    if (c.service === 'instagram' && c.type === 'profile') {
      return 'This is a personal account. Switch it to Business or Creator, then reconnect it in Buffer.'
    }
    return null
  }

  const upload = (organizationId, file, filename) => repeatable(async () => {
    const b64 = text => Buffer.from(text).toString('base64')
    const { res, body } = await send(uploadUrl, {
      method: 'POST',
      headers: {
        'Tus-Resumable': '1.0.0',
        'Content-Type': 'application/offset+octet-stream',
        'Upload-Length': String(file.length),
        'Upload-Metadata': `filename ${b64(filename)},organizationId ${b64(organizationId)}`,
      },
      body: file,
    }, 90_000)
    if (res.status === 403) {
      throw new BufferError('The Buffer key is not allowed to upload images. Create a new key with every permission ticked.')
    }
    if (!res.ok) throw new BufferError(`Buffer did not accept the image (${res.status}). ${body.slice(0, 200)}`)
    const asset = JSON.parse(body)
    if (!asset.id) throw new BufferError('Buffer did not return an image ID.')
    return asset.id
  })

  /** Publishes now and returns Buffer's post ID. Never posts twice after a lost answer. */
  async function createPost({ channel, text, assetId }) {
    const input = {
      channelId: channel.id,
      text,
      schedulingType: 'automatic',
      mode: 'shareNow',
      assets: [{ image: { id: assetId } }],
      ...(POST_METADATA[channel.service] && { metadata: POST_METADATA[channel.service] }),
    }
    const since = Date.now()
    for (let attempt = 1; ; attempt++) {
      try {
        const { createPost: result } = await graphql(
          `mutation ($input: CreatePostInput!) {
            createPost(input: $input) {
              ... on PostActionSuccess { post { id } }
              ... on MutationError { message }
            }
          }`, { input })
        if (result?.post?.id) return result.post.id
        throw new BufferError(result?.message ?? 'Buffer did not accept the post.')
      } catch (err) {
        if (err.retryAfter && err.retryAfter <= 60 && attempt < 3) {
          await sleep(err.retryAfter * 1000)
          continue
        }
        if (!err.maybeDone) throw err
        await sleep(5000)
        const existing = await findPost({ channel, text, since })
        if (existing) return existing
        if (attempt >= 2) throw new BufferError(err.message)
      }
    }
  }

  /** Looks for a post we may have created already. Throws `maybeDone` if Buffer can't tell us. */
  async function findPost({ channel, text, since }) {
    try {
      const { posts } = await repeatable(() => graphql(
        `query ($input: PostsInput!) {
          posts(first: 20, input: $input) { edges { node { id text createdAt } } }
        }`, {
          input: {
            organizationId: channel.organizationId,
            filter: { channelIds: [channel.id], startDate: new Date(since - 120_000).toISOString() },
          },
        }))
      // The clocks of this computer and Buffer can differ a little.
      return posts.edges.map(e => e.node)
        .find(p => p.text?.trim() === text.trim() && Date.parse(p.createdAt) >= since - 60_000)?.id ?? null
    } catch (err) {
      throw new BufferError(err.message, { maybeDone: true })
    }
  }

  /** Waits until the post is live. Status is 'sent', 'error' or 'waiting' when time ran out. */
  async function waitUntilLive(postId) {
    // About 4 minutes in 13 requests, well inside the free limit of 150 per 15 minutes.
    const waits = [3, 3, 4, 5, 10, 15, 20, 20, 30, 30, 30, 30, 40]
    let lastError
    for (const seconds of waits) {
      await sleep(seconds * 1000)
      try {
        const { post } = await graphql(
          'query ($id: PostId!) { post(input: { id: $id }) { status externalLink error { message } } }', { id: postId })
        lastError = undefined
        if (post.status === 'sent') return { status: 'sent', link: post.externalLink }
        if (post.status === 'error') return { status: 'error', error: post.error?.message ?? 'The platform refused the post.' }
      } catch (err) {
        lastError = err.message
      }
    }
    return { status: 'waiting', error: lastError }
  }

  return { listChannels, upload, createPost, findPost, waitUntilLive }
}
