/**
 * Content-aware split suggestions for long vertical images (webtoon strips).
 *
 * The image is downscaled and every pixel row is scored. A panel gutter is a
 * band that is uniform across the full width, clearly separated from the
 * artwork above and below it, and narrow enough to be a gutter rather than a
 * flat area inside a panel. When no gutters can be found, very tall images
 * fall back to an even split so the tool still starts with usable bars.
 */

export interface SplitGuess {
  cuts: number[]
  method: 'gutters' | 'even' | 'none'
}

const DETECT_WIDTH = 320
/** How much a row may deviate from its own colour and still count as flat. */
const FLAT_STDDEV = 9
/** Per-channel distance from the row mean that still counts as "same colour". */
const CLOSE_DIFF = 12
const CLOSE_FRACTION = 0.95
/** A jump in row colour means the flat run has moved on to a different band. */
const BAND_COLOR_JUMP = 18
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

function averageColor(
  meanR: Float32Array,
  meanG: Float32Array,
  meanB: Float32Array,
  start: number,
  end: number
): [number, number, number] {
  const from = Math.max(0, start)
  const to = Math.max(from, Math.min(end, meanR.length))
  if (to <= from) return [0, 0, 0]
  let r = 0
  let g = 0
  let b = 0
  for (let y = from; y < to; y++) {
    r += meanR[y]
    g += meanG[y]
    b += meanB[y]
  }
  const n = to - from
  return [r / n, g / n, b / n]
}

function colorDistance(a: [number, number, number], b: [number, number, number]): number {
  return (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])) / 3
}

/** Strongest row-to-row edge within a small window around `center`. */
function peakEdge(edge: Float32Array, center: number): number {
  let peak = 0
  for (let y = Math.max(0, center - 1); y <= Math.min(edge.length - 1, center + 1); y++) {
    peak = Math.max(peak, edge[y])
  }
  return peak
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

    const meanR = new Float32Array(dh)
    const meanG = new Float32Array(dh)
    const meanB = new Float32Array(dh)
    const flat = new Uint8Array(dh)
    const edge = new Float32Array(dh)
    const pixels = dw

    for (let y = 0; y < dh; y++) {
      const base = y * dw * 4
      let sr = 0
      let sg = 0
      let sb = 0
      for (let x = 0; x < dw; x++) {
        const i = base + x * 4
        sr += px[i]
        sg += px[i + 1]
        sb += px[i + 2]
      }
      const r = sr / pixels
      const g = sg / pixels
      const b = sb / pixels
      meanR[y] = r
      meanG[y] = g
      meanB[y] = b

      let vr = 0
      let vg = 0
      let vb = 0
      let close = 0
      let edgeSum = 0
      const prevBase = base - dw * 4
      for (let x = 0; x < dw; x++) {
        const i = base + x * 4
        const dr = px[i] - r
        const dg = px[i + 1] - g
        const db = px[i + 2] - b
        vr += dr * dr
        vg += dg * dg
        vb += db * db
        if (Math.max(Math.abs(dr), Math.abs(dg), Math.abs(db)) <= CLOSE_DIFF) close++
        if (y > 0) {
          const p = prevBase + x * 4
          const lum = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]
          const prevLum =
            0.2126 * px[p] + 0.7152 * px[p + 1] + 0.0722 * px[p + 2]
          edgeSum += Math.abs(lum - prevLum)
        }
      }
      const maxStd = Math.sqrt(Math.max(vr, vg, vb) / pixels)
      flat[y] = maxStd <= FLAT_STDDEV && close / pixels >= CLOSE_FRACTION ? 1 : 0
      edge[y] = y > 0 ? edgeSum / pixels : 0
    }

    // Find uniform bands, tolerating a couple of noisy rows inside a gutter but
    // never merging two different flat colours (a dark page gap and the white
    // gutter inside it are separate bands).
    const bands: { start: number; end: number }[] = []
    let runStart = -1
    let lastFlat = -1
    for (let y = 0; y < dh; y++) {
      if (flat[y] === 1) {
        if (runStart < 0) {
          runStart = y
        } else {
          const jump = colorDistance(
            [meanR[y], meanG[y], meanB[y]],
            [meanR[lastFlat], meanG[lastFlat], meanB[lastFlat]]
          )
          if (jump > BAND_COLOR_JUMP) {
            bands.push({ start: runStart, end: lastFlat + 1 })
            runStart = y
          }
        }
        lastFlat = y
      } else if (runStart >= 0 && y - lastFlat > 2) {
        bands.push({ start: runStart, end: lastFlat + 1 })
        runStart = -1
      }
    }
    if (runStart >= 0) bands.push({ start: runStart, end: lastFlat + 1 })

    const minBandPx = Math.max(3, height * 0.0015)
    const maxBandPx = Math.max(30, height * 0.04)
    const minPage = Math.max(90, Math.round(width * 0.3))
    const maxPage = Math.max(720, Math.round(width * 2.8))
    const candidates: { y: number; score: number }[] = []

    for (const band of bands) {
      const bandPx = (band.end - band.start) / scale
      if (bandPx < minBandPx || bandPx > maxBandPx) continue

      const topEdge = peakEdge(edge, band.start)
      const bottomEdge = peakEdge(edge, band.end)
      // A real gutter starts and ends at a visible edge. A flat patch inside
      // artwork usually fades in and out instead.
      if (Math.min(topEdge, bottomEdge) < 2.5 || Math.max(topEdge, bottomEdge) < 8) continue

      const gutter = averageColor(meanR, meanG, meanB, band.start, band.end)
      const above = averageColor(
        meanR,
        meanG,
        meanB,
        band.start - 8,
        band.start
      )
      const below = averageColor(meanR, meanG, meanB, band.end, band.end + 8)
      const aboveDiff = colorDistance(gutter, above)
      const belowDiff = colorDistance(gutter, below)
      const strongContrast = Math.max(aboveDiff, belowDiff)
      const weakContrast = Math.min(aboveDiff, belowDiff)
      if (strongContrast < 10 || weakContrast < 3) continue

      const y = (band.start + band.end - 1) / 2 / scale
      const gutterLum =
        0.2126 * gutter[0] + 0.7152 * gutter[1] + 0.0722 * gutter[2]
      // Prefer true white/black gutters and narrower bands over the coloured
      // page background that often surrounds them.
      const extremeness = Math.max(0, gutterLum - 190) + Math.max(0, 55 - gutterLum)
      const score =
        Math.min(topEdge, bottomEdge) +
        strongContrast * 0.4 +
        extremeness * 0.6 -
        bandPx * 0.15
      candidates.push({ y, score })
    }

    // Prefer the strongest gutters, then require pages to be a usable height.
    const accepted: number[] = []
    for (const candidate of candidates.sort((a, b) => b.score - a.score)) {
      if (candidate.y < minPage || candidate.y > height - minPage) continue
      if (accepted.some((y) => Math.abs(y - candidate.y) < minPage)) continue
      accepted.push(candidate.y)
    }

    const cuts = cleanCuts(accepted, height, minPage, maxPage)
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
