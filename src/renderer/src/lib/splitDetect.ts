/**
 * Content-aware split suggestions for long vertical images (webtoon strips).
 *
 * The image is downscaled and every pixel row is scored. Panel gutters are
 * rows that are almost perfectly uniform and either near-white or near-black,
 * which is how a strip usually separates its panels. When no gutters can be
 * found, very tall images fall back to an even split so the tool still starts
 * with usable bars.
 */

export interface SplitGuess {
  cuts: number[]
  method: 'gutters' | 'even' | 'none'
}

const DETECT_WIDTH = 200
/** How much of a row may deviate from its own colour and still count as gutter. */
const FLAT_STDDEV = 7
const WHITE_FRACTION = 0.94
const MAX_PAGES = 40

function cleanCuts(raw: number[], height: number, minPage: number, maxPage: number): number[] {
  const sorted = raw
    .filter((y) => Number.isFinite(y) && y >= minPage && y <= height - minPage)
    .sort((a, b) => a - b)

  const cuts: number[] = []
  for (const y of sorted) {
    const previous = cuts[cuts.length - 1]
    if (previous === undefined || y - previous >= minPage) cuts.push(Math.round(y))
  }

  // Never leave a page taller than the target: split the middle of long runs.
  const points = [0, ...cuts, height]
  const out: number[] = []
  for (let i = 0; i < points.length - 1; i++) {
    const start = points[i]
    const span = points[i + 1] - start
    if (span > maxPage) {
      const parts = Math.ceil(span / maxPage)
      for (let p = 1; p < parts; p++) out.push(Math.round(start + (span * p) / parts))
    }
    if (i < cuts.length) out.push(cuts[i])
  }

  return [...new Set(out)]
    .sort((a, b) => a - b)
    .filter((y) => y >= minPage && y <= height - minPage)
    .slice(0, MAX_PAGES)
}

export async function guessSplits(
  url: string,
  width: number,
  height: number
): Promise<SplitGuess> {
  if (!width || !height) return { cuts: [], method: 'none' }

  const res = await fetch(url)
  if (!res.ok) throw new Error(`Could not read image (${res.status})`)
  const blob = await res.blob()
  const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' })

  try {
    const scale = Math.min(1, DETECT_WIDTH / bitmap.width)
    const dw = Math.max(1, Math.round(bitmap.width * scale))
    const dh = Math.max(1, Math.round(bitmap.height * scale))

    const canvas = document.createElement('canvas')
    canvas.width = dw
    canvas.height = dh
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return { cuts: [], method: 'none' }
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(bitmap, 0, 0, dw, dh)
    const px = ctx.getImageData(0, 0, dw, dh).data

    const gutterRow = new Uint8Array(dh)
    const pixels = dw
    for (let y = 0; y < dh; y++) {
      let sum = 0
      let sumSq = 0
      let white = 0
      const base = y * dw * 4
      for (let x = 0; x < dw; x++) {
        const i = base + x * 4
        const lum = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]
        sum += lum
        sumSq += lum * lum
        if (lum >= 232) white++
      }
      const mean = sum / pixels
      const sd = Math.sqrt(Math.max(0, sumSq / pixels - mean * mean))
      const pale = white / pixels >= WHITE_FRACTION && mean >= 205
      const flat = sd <= FLAT_STDDEV && (mean >= 225 || mean <= 35)
      gutterRow[y] = pale || flat ? 1 : 0
    }

    // A gutter must be a real band, not a one-pixel scanline.
    const minBand = Math.max(2, Math.round(Math.max(4, height * 0.002) * scale))
    const candidates: number[] = []
    let runStart = -1
    for (let y = 0; y <= dh; y++) {
      const isGutter = y < dh && gutterRow[y] === 1
      if (isGutter && runStart < 0) runStart = y
      else if (!isGutter && runStart >= 0) {
        if (y - runStart >= minBand) {
          candidates.push((runStart + (y - runStart) / 2) / scale)
        }
        runStart = -1
      }
    }

    const minPage = Math.max(90, Math.round(width * 0.3))
    const maxPage = Math.max(720, Math.round(width * 2.8))
    const cuts = cleanCuts(candidates, height, minPage, maxPage)
    if (cuts.length) return { cuts, method: 'gutters' }

    // No gutters: only guess for genuinely long strips. A portrait photo
    // should open with no bars rather than being chopped in half.
    if (height / width >= 2.2) {
      const target = Math.max(720, width * 1.8)
      const count = Math.max(2, Math.min(MAX_PAGES, Math.round(height / target)))
      const even = Array.from({ length: count - 1 }, (_, i) =>
        Math.round((height * (i + 1)) / count)
      )
      return { cuts: even, method: 'even' }
    }

    return { cuts: [], method: 'none' }
  } finally {
    bitmap.close()
  }
}
