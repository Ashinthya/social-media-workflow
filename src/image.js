import sharp from 'sharp'

// Instagram rejects feed images outside 4:5 (tall) to 1.91:1 (wide).
const MIN_RATIO = 4 / 5
const MAX_RATIO = 1.91
const MAX_SIDE = 2048

/**
 * Turns whatever was posted into two clean JPEGs:
 * `original` keeps the flyer's shape, `instagram` is padded so nothing is cropped.
 */
export async function prepareImages(input) {
  const { data: original, info } = await sharp(input, { failOn: 'error' })
    .rotate()
    .flatten({ background: '#ffffff' })
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
    .toColourspace('srgb')
    .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
    .toBuffer({ resolveWithObject: true })

  return { original, instagram: await fitInstagram(original, info.width, info.height) }
}

async function fitInstagram(image, width, height) {
  const ratio = width / height
  const target = Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio))

  // Never cut the flyer: grow the short side, then keep the width in Instagram's range.
  const fullWidth = ratio < target ? height * target : width
  const w = Math.round(Math.min(1440, Math.max(1080, fullWidth)))
  // Rounding must not push the shape back outside the limits.
  const h = target === MIN_RATIO ? Math.floor(w / target) : Math.ceil(w / target)

  const jpeg = pipeline => pipeline.jpeg({ quality: 90 }).toBuffer()
  if (ratio === target) return jpeg(sharp(image).resize(w, h, { fit: 'fill' }))

  const [background, flyer] = await Promise.all([
    softBackground(image, w, h),
    sharp(image).resize(w, h, { fit: 'inside' }).toBuffer(),
  ])
  return jpeg(sharp(background).composite([{ input: flyer, gravity: 'centre' }]))
}

/** Blurring a small copy and enlarging it looks the same and is much faster on a small server. */
async function softBackground(image, w, h) {
  const small = await sharp(image)
    .resize(Math.round(w / 8), Math.round(h / 8), { fit: 'cover' }).blur(5).modulate({ brightness: 0.8 }).toBuffer()
  return sharp(small).resize(w, h, { fit: 'fill', kernel: 'cubic' }).toBuffer()
}
