// The workflow itself: group message -> check -> save -> publish everywhere -> report back.

import { createHash } from 'node:crypto'
import { captionFor, hasPostTag, parsePost } from './caption.js'
import { LABELS, TARGETS } from './db.js'
import { prepareImages } from './image.js'
import { packMessage, unpackMessage } from './whatsapp.js'

const HOUR = 3_600_000
const LATE_LIMIT = 6 * HOUR // flyers posted while the app was off still go out within this time
const REPEAT_WINDOW = HOUR // the same flyer and caption twice within this time is a mistake
const COMMAND = /^#(now|cancel)$/i

const ICON = { sent: '✅', failed: '❌', unconfirmed: '⚠️', pending: '⏳', publishing: '⏳' }

export function formatTime(ms, now = Date.now()) {
  const date = new Date(ms)
  const time = date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  const tomorrow = new Date(now)
  tomorrow.setDate(tomorrow.getDate() + 1)
  if (date.toDateString() === new Date(now).toDateString()) return `today at ${time}`
  if (date.toDateString() === tomorrow.toDateString()) return `tomorrow at ${time}`
  return `${date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} at ${time}`
}

export function createPublisher({ db, whatsapp, buffer, logger, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const active = new Map() // post ID -> running publish
  const handling = new Set() // message IDs being read right now

  const quietly = (promise, what) => promise.catch(err => logger.warn({ err: err?.message }, what))
  const reply = (raw, text) => quietly(whatsapp.reply(raw.key.remoteJid, text, raw), 'Could not reply in the group')
  const react = (raw, emoji) => quietly(whatsapp.react(raw, emoji), 'Could not react in the group')

  async function onMessage(m) {
    const group = db.getSetting('group')
    if (!group || m.groupId !== group.id) return
    if (m.timestamp < group.since || m.timestamp < Date.now() - LATE_LIMIT) return
    if (handling.has(m.id)) return
    handling.add(m.id)
    try {
      if (!await db.hasMessage(m.id)) await respond(m)
    } catch (err) {
      logger.error({ err: err?.message }, 'Could not handle a message')
      if (!m.hasImage || !hasPostTag(m.text)) return
      react(m.raw, '❌')
      await reply(m.raw, 'Something went wrong while saving that flyer. Check the status page before sending it again.')
    } finally {
      handling.delete(m.id)
    }
  }

  async function respond(m) {
    if (!m.hasImage) {
      const command = COMMAND.exec(m.text.trim())?.[1].toLowerCase()
      if (command) return onCommand(command, m)
      if (hasPostTag(m.text)) await reply(m.raw, 'No flyer found. Send the image with #post at the start of its caption.')
      return
    }

    if (!hasPostTag(m.text)) {
      // A captioned image might be a forgotten tag. A bare image is just chat.
      if (m.text.trim()) await reply(m.raw, 'Not published. To publish a flyer, start its caption with #post')
      return
    }

    const { caption, publishAt } = parsePost(m.text, new Date(m.timestamp))
    if (!caption) {
      await reply(m.raw, 'Not published. Add a caption after #post and send the flyer again.')
      return
    }
    react(m.raw, '⏳')

    let images
    let hash
    try {
      const flyer = await download(m.raw)
      hash = createHash('sha256').update(flyer).update('\0').update(caption).digest('hex')
      images = await prepareImages(flyer)
    } catch (err) {
      logger.error({ err: err?.message }, 'Could not read the flyer')
      react(m.raw, '❌')
      await reply(m.raw, 'Could not read that image, so nothing was published. Please send it again.')
      return
    }

    if (await db.isDuplicate(hash, Date.now() - REPEAT_WINDOW)) {
      react(m.raw, '')
      await reply(m.raw, 'This flyer was already posted in the last hour, so it was not published again.')
      return
    }

    const post = await db.addPost({
      messageId: m.id, message: packMessage(m.raw), sender: m.sender, caption, hash,
      createdAt: Date.now(), publishAt: publishAt?.getTime(),
    })
    if (!post) return
    try {
      await db.saveImages(post.id, images)
    } catch (err) {
      await quietly(db.updatePost(post.id, { state: 'cancelled' }), 'Could not cancel the post')
      throw err
    }

    if (publishAt && publishAt > new Date()) {
      await reply(m.raw, `⏰ Scheduled for ${formatTime(publishAt)}.\nReply #now to publish it right away, or #cancel to stop it.`)
      return
    }
    await publish(post.id)
  }

  async function download(raw) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await whatsapp.download(raw)
      } catch (err) {
        if (attempt === 3) throw err
        await sleep(attempt * 2000)
      }
    }
  }

  async function onCommand(command, m) {
    const quoted = m.raw.message?.extendedTextMessage?.contextInfo?.stanzaId
    const scheduled = await db.postsByState('scheduled')
    const post = scheduled.find(p => p.message_id === quoted) ?? scheduled.toSorted((a, b) => b.id - a.id)[0]
    if (!post) return reply(m.raw, 'There is no scheduled post.')
    if (command === 'now') return publish(post.id)
    await cancel(post.id)
    await reply(m.raw, 'Scheduled post cancelled.')
  }

  async function cancel(id) {
    if (!await db.cancel(id)) throw new Error('Only a scheduled post can be cancelled.')
    const raw = unpackMessage((await db.getPost(id)).message)
    if (raw) react(raw, '')
  }

  /** Publishes every platform that is not done yet, all at the same time. */
  function publish(id, targets = TARGETS) {
    if (active.has(id)) return active.get(id)
    const run = (async () => {
      if (!await db.claim(id)) return
      const post = await db.getPost(id)
      const todo = post.results.filter(r => targets.includes(r.target) && ['pending', 'publishing'].includes(r.status))
      await Promise.all(todo.map(r => publishTo(post, r)))
      await db.updatePost(id, { state: 'done' })
      if (todo.length) await report(id)
    })().finally(() => active.delete(id))
    active.set(id, run)
    return run
  }

  async function publishTo(post, result) {
    const { target } = result
    const save = fields => db.updateResult(post.id, target, fields)
    try {
      const outcome = await (target === 'channel' ? toChannel : toBuffer)(post, result, save)
      await save({ status: outcome.status, link: outcome.link ?? null, error: outcome.error ?? null })
    } catch (err) {
      logger.error({ target, err: err?.message }, 'Publishing failed')
      await save({ status: err.maybeDone ? 'unconfirmed' : 'failed', error: err.message })
    }
  }

  async function toChannel(post, result, save) {
    // The app stopped right after handing the post over, so it may be live already.
    if (result.status === 'publishing' && result.external_id) {
      return { status: 'unconfirmed', error: 'The app stopped while posting. Check the Channel.' }
    }
    const channel = db.getSetting('channel')
    if (!channel) throw new Error('No Channel chosen. Add it on the setup page.')
    const image = await db.readImage(post.id, 'original')
    const messageId = whatsapp.newMessageId()
    await save({ status: 'publishing', external_id: messageId, started_at: Date.now(), error: null })
    return whatsapp.postToChannel({ channel, image, caption: captionFor('channel', post.caption), messageId })
  }

  async function toBuffer(post, result, save) {
    const { target } = result
    const channel = db.getSetting('buffer')?.[target]
    if (!channel) throw new Error(`No ${LABELS[target]} account chosen. Add it on the setup page.`)
    const text = captionFor(target, post.caption)

    let postId = result.external_id
    if (!postId && result.status === 'publishing') {
      postId = await buffer.findPost({ channel, text, since: result.started_at })
    }
    if (!postId) {
      await save({ status: 'publishing', started_at: Date.now(), error: null })
      const image = await db.readImage(post.id, target === 'instagram' ? 'instagram' : 'original')
      const assetId = await buffer.upload(channel.organizationId, image, `flyer-${post.id}.jpg`)
      postId = await buffer.createPost({ channel, text, assetId })
    }
    await save({ external_id: postId })

    const live = await buffer.waitUntilLive(postId)
    if (live.status === 'sent') return { status: 'sent', link: live.link }
    if (live.status === 'error') return { status: 'failed', error: live.error }
    return { status: 'unconfirmed', error: 'Buffer is still publishing it. Check again in a few minutes.' }
  }

  async function report(id) {
    const post = await db.getPost(id)
    const raw = unpackMessage(post.message)
    if (!raw) return
    const allSent = post.results.every(r => r.status === 'sent')
    const lines = post.results.map(r => {
      const detail = r.status === 'sent' ? r.link : r.error
      return `${ICON[r.status]} ${LABELS[r.target]}${detail ? `\n${detail}` : ''}`
    })
    react(raw, allSent ? '✅' : '⚠️')
    try {
      await whatsapp.reply(raw.key.remoteJid, `${allSent ? 'Published everywhere' : 'Finished, but not everything went out'}\n\n${lines.join('\n')}`, raw)
    } catch (err) {
      logger.warn({ err: err?.message }, 'Could not report back to the group')
    }
  }

  /** Tries one platform again. An unconfirmed Buffer post is checked again, not posted twice. */
  async function retry(id, target) {
    const result = (await db.getPost(id))?.results.find(r => r.target === target)
    if (!result || !['failed', 'unconfirmed'].includes(result.status)) throw new Error('Nothing to retry.')
    if (active.has(id)) throw new Error('This post is still being published. Try again in a moment.')
    const checkAgain = result.status === 'unconfirmed' && target !== 'channel'
    await db.updateResult(id, target, checkAgain
      ? { status: 'publishing', error: null }
      : { status: 'pending', external_id: null, link: null, error: null })
    background(publish(id, [target]))
  }

  async function publishNow(id) {
    if ((await db.getPost(id))?.state !== 'scheduled') throw new Error('This post is not scheduled.')
    background(publish(id))
  }

  async function resume(state) {
    for (const post of await db.postsByState(state)) {
      if (state !== 'scheduled' || post.publish_at <= Date.now()) background(publish(post.id))
    }
  }

  const background = promise => promise.catch(err => logger.error({ err: err?.message }, 'Publishing stopped unexpectedly'))

  /** Finishes whatever a restart interrupted, then keeps an eye on the schedule. */
  function start() {
    for (const state of ['queued', 'publishing', 'scheduled']) background(resume(state))
    const timer = setInterval(() => background(resume('scheduled')), 5000)
    return () => clearInterval(timer)
  }

  /** Waits for work in progress, but not longer than `limit` milliseconds. */
  async function settle(limit = 20_000) {
    const end = Date.now() + limit
    while ((active.size || handling.size) && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20))
  }

  return { onMessage, publishNow, cancel, retry, start, settle }
}
