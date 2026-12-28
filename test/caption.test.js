import assert from 'node:assert/strict'
import { test } from 'node:test'
import { captionFor, hasPostTag, parsePost, stripWhatsAppFormatting } from '../src/caption.js'

const now = new Date(2026, 11, 28, 15, 0)
const at = (day, h, m = 0) => new Date(2026, 11, day, h, m).getTime()
const read = text => {
  const p = parsePost(text, now)
  return p && [p.caption, p.publishAt?.getTime() ?? null]
}

test('only captions starting with #post are posts', () => {
  for (const yes of ['#post Hi', '#POST Hi', '  \u200e#Post\nHi', '#post: Hi', '#post']) assert.ok(hasPostTag(yes), yes)
  for (const no of ['Hi', '', undefined, 'see #post', '#posting Hi', '#poster', '#post_1 Hi', 'post Hi']) assert.ok(!hasPostTag(no), String(no))
})

test('keeps the caption exactly as written', () => {
  assert.deepEqual(read('#post Join us!\n\nVenue: Hall A\n#csess'), ['Join us!\n\nVenue: Hall A\n#csess', null])
  assert.deepEqual(read('#post: Join us'), ['Join us', null])
  assert.deepEqual(read('#post #hackathon starts'), ['#hackathon starts', null])
  assert.deepEqual(read('#post'), ['', null])
})

test('reads a schedule after #post', () => {
  assert.deepEqual(read('#post 8pm Big news'), ['Big news', at(28, 20)])
  assert.deepEqual(read('#post 8:30 PM\nBig news'), ['Big news', at(28, 20, 30)])
  assert.deepEqual(read('#post 20:15 Big news'), ['Big news', at(28, 20, 15)])
  assert.deepEqual(read('#post at 8 p.m. Big news'), ['Big news', at(28, 20)])
  assert.deepEqual(read('#post tomorrow 9am - Big news'), ['Big news', at(29, 9)])
  assert.deepEqual(read('#post 12am Big news'), ['Big news', at(29, 0)])
  assert.deepEqual(read('#post 9am Big news'), ['Big news', at(29, 9)], 'a passed time means tomorrow')
})

test('does not mistake ordinary captions for a schedule', () => {
  for (const c of ['5 tips for exams', '8 March is Women\'s Day', '2026 awards', '8pm - 10pm Workshop', '8pm to 10pm Workshop', '3:2 win today', '25:00 x', '13pm x', '10:30:45 run', '8pmish party', 'today 9am was fun']) {
    assert.deepEqual(read(`#post ${c}`), [c, null], c)
  }
})

test('removes WhatsApp formatting but not real symbols', () => {
  assert.equal(stripWhatsAppFormatting('*Big* _news_ ~old~ *_both_*!'), 'Big news old both!')
  for (const same of ['a_b_c @my_name_here', '2 * 3 * 4', 'https://x.com/a_b_c?d=_e_f', '* item\n* item', '~5 pm ~6 pm']) {
    assert.equal(stripWhatsAppFormatting(same), same)
  }
})

test('shortens captions only where a platform needs it', () => {
  const long = 'word '.repeat(1000).trim()
  assert.ok(captionFor('instagram', long).length <= 2200)
  assert.ok(captionFor('linkedin', long).length <= 3000)
  assert.ok(captionFor('instagram', long).endsWith('word…'))
  assert.equal(captionFor('facebook', long), long)
  assert.equal(captionFor('channel', '*Bold*'), '*Bold*')
  assert.ok(!/[\uD800-\uDBFF]…$/.test(captionFor('instagram', '😀'.repeat(1500))))
})
