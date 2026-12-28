import assert from 'node:assert/strict'
import { test } from 'node:test'
import sharp from 'sharp'
import { prepareImages } from '../src/image.js'

const flyer = (width, height, format = 'png') =>
  sharp({ create: { width, height, channels: 3, background: '#d02040' } }).toFormat(format).toBuffer()

for (const [name, w, h] of [['A4', 1240, 1754], ['story', 1080, 1920], ['square', 1080, 1080], ['4:5', 1080, 1350],
  ['wide', 1920, 1080], ['banner', 3000, 600], ['tiny', 200, 283], ['strip', 100, 2000], ['odd', 1131, 1600], ['3:4', 1200, 1600]]) {
  test(`${name} flyer fits Instagram without cropping`, async () => {
    const { original, instagram } = await prepareImages(await flyer(w, h))
    const ig = await sharp(instagram).metadata()
    const ratio = ig.width / ig.height
    assert.equal(ig.format, 'jpeg')
    assert.ok(ratio >= 0.8 && ratio <= 1.91, `ratio ${ratio}`)
    assert.ok(ig.width >= 1080 && ig.width <= 1440, `width ${ig.width}`)
    assert.ok(instagram.length < 8_000_000)
    const o = await sharp(original).metadata()
    assert.ok(Math.abs(o.width / o.height - w / h) < 0.01, 'original keeps its shape')
  })
}

test('accepts WebP, transparency and sideways phone photos', async () => {
  await prepareImages(await flyer(800, 800, 'webp'))
  const clear = await sharp({ create: { width: 500, height: 500, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer()
  const { data } = await sharp((await prepareImages(clear)).original).raw().toBuffer({ resolveWithObject: true })
  assert.ok(data[0] > 250, 'transparent areas become white, not black')
  const sideways = await sharp(await flyer(1000, 700)).jpeg().withMetadata({ orientation: 6 }).toBuffer()
  const o = await sharp((await prepareImages(sideways)).original).metadata()
  assert.deepEqual([o.width, o.height], [700, 1000])
})

test('rejects a file that is not an image', () => assert.rejects(prepareImages(Buffer.from('not an image'))))
