import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fileUrl } from '@shared/api'
import type { SplitPage } from '@shared/types'
import { useItem, useStore } from '../store'
import { Modal } from './ui'
import { Icon } from './Icon'
import { cx } from '../lib/util'
import { guessSplits } from '../lib/splitDetect'
import { encodeImageData } from '../lib/convertRunner'

/** Minimum distance between two cut bars, in original image pixels. */
const MIN_GAP_PX = 48
const MIN_GAP_SCREEN = 18

export function ComicSplitter(): React.JSX.Element | null {
  const id = useStore((s) => s.splitToolId)
  const item = useItem(id)
  const close = useStore((s) => s.setSplitTool)
  const createSplitComic = useStore((s) => s.createSplitComic)
  const toast = useStore((s) => s.toast)

  const [cuts, setCuts] = useState<number[]>([])
  const [method, setMethod] = useState<'gutters' | 'even' | 'none' | null>(null)
  const [guessing, setGuessing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')
  const [dragging, setDragging] = useState<number | null>(null)

  const stageRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ index: number; pointerId: number } | null>(null)
  const guessRef = useRef(0)

  function scrollToFirstBar(): void {
    const scroller = scrollRef.current
    if (!scroller) return
    const bar = scroller.querySelector<HTMLElement>('.split-bar')
    if (!bar) return
    const top =
      bar.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
    scroller.scrollTop = Math.max(0, top - scroller.clientHeight / 2)
  }

  const runGuess = useCallback(async () => {
    if (!item) return
    const token = ++guessRef.current
    setGuessing(true)
    try {
      const guess = await guessSplits(fileUrl(item.file), item.width, item.height)
      if (token !== guessRef.current) return
      setCuts(guess.cuts)
      setMethod(guess.method)
      if (guess.cuts.length) {
        // Bring the first bar into view: a long strip starts scrolled to the
        // top, where none of the automatically placed breaks are visible.
        requestAnimationFrame(() => requestAnimationFrame(scrollToFirstBar))
      }
    } catch (err) {
      if (token !== guessRef.current) return
      setCuts([])
      setMethod('none')
      toast(err instanceof Error ? err.message : 'Could not analyse the image', 'error')
    } finally {
      if (token === guessRef.current) setGuessing(false)
    }
  }, [item?.id, item?.file, item?.width, item?.height, toast])

  useEffect(() => {
    setCuts([])
    setMethod(null)
    setDragging(null)
    setBusy(false)
    setProgress('')
    if (item) void runGuess()
    return () => {
      guessRef.current++
    }
  }, [item?.id])

  const ranges = useMemo(() => {
    if (!item) return []
    const points = [0, ...cuts.filter((cut) => cut > 0 && cut < item.height), item.height]
    return points.slice(1).map((end, i) => ({ start: points[i], end }))
  }, [cuts, item?.height])

  if (!item) return null

  function addBar(): void {
    if (!item) return
    const points = [0, ...cuts, item.height]
    let gap = -1
    let at = 0
    for (let i = 0; i < points.length - 1; i++) {
      const span = points[i + 1] - points[i]
      if (span > gap) {
        gap = span
        at = points[i] + span / 2
      }
    }
    if (gap < MIN_GAP_PX * 2) {
      toast('There is no room for another split bar', 'info')
      return
    }
    setCuts((current) => [...current, Math.round(at)].sort((a, b) => a - b))
  }

  function removeBar(index: number): void {
    setCuts((current) => current.filter((_, i) => i !== index))
  }

  function cutFromPointer(e: React.PointerEvent): number {
    const stage = stageRef.current
    if (!stage || !item) return 0
    const rect = stage.getBoundingClientRect()
    if (!rect.height) return 0
    return ((e.clientY - rect.top) / rect.height) * item.height
  }

  function beginDrag(e: React.PointerEvent<HTMLDivElement>, index: number): void {
    if (busy) return
    e.preventDefault()
    e.stopPropagation()
    dragRef.current = { index, pointerId: e.pointerId }
    setDragging(index)
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      /* Synthetic pointers (smoke tests) have no capture target. */
    }
  }

  function moveDrag(e: React.PointerEvent<HTMLDivElement>): void {
    const drag = dragRef.current
    if (!drag || !item) return
    e.preventDefault()
    const stage = stageRef.current
    const rect = stage?.getBoundingClientRect()
    const minGap = rect?.height
      ? (MIN_GAP_SCREEN / rect.height) * item.height
      : MIN_GAP_PX
    const y = cutFromPointer(e)
    setCuts((current) => {
      const next = [...current]
      const previous = drag.index > 0 ? next[drag.index - 1] + minGap : minGap
      const following =
        drag.index < next.length - 1 ? next[drag.index + 1] - minGap : item.height - minGap
      next[drag.index] = Math.round(Math.max(previous, Math.min(following, y)))
      return next
    })
  }

  function endDrag(e: React.PointerEvent<HTMLDivElement>): void {
    if (!dragRef.current) return
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      /* Capture may already be gone. */
    }
    dragRef.current = null
    setDragging(null)
  }

  async function confirm(): Promise<void> {
    if (!item || busy) return
    if (!cuts.length) {
      toast('Add at least one split bar first', 'info')
      return
    }
    setBusy(true)
    let bitmap: ImageBitmap | null = null
    try {
      const res = await fetch(fileUrl(item.file))
      if (!res.ok) throw new Error(`Could not read the image (${res.status})`)
      const blob = await res.blob()
      bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' })
      const width = bitmap.width
      const height = bitmap.height
      const points = [0, ...cuts.filter((cut) => cut > 0 && cut < height), height]
      const total = points.length - 1
      const pages: SplitPage[] = []
      let thumb: ArrayBuffer | undefined

      for (let i = 0; i < total; i++) {
        const start = Math.round(points[i])
        const end = Math.round(points[i + 1])
        const sliceHeight = end - start
        if (sliceHeight < 1) continue
        setProgress(`Encoding page ${i + 1} of ${total}…`)
        // Let the progress text paint before libwebp blocks this thread.
        await new Promise<void>((resolve) => setTimeout(resolve, 0))

        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = sliceHeight
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (!ctx) throw new Error('Canvas unavailable')
        ctx.drawImage(bitmap, 0, start, width, sliceHeight, 0, 0, width, sliceHeight)

        if (!thumb) {
          const thumbCanvas = document.createElement('canvas')
          const scale = Math.min(1, 480 / Math.max(width, sliceHeight))
          thumbCanvas.width = Math.max(1, Math.round(width * scale))
          thumbCanvas.height = Math.max(1, Math.round(sliceHeight * scale))
          const thumbCtx = thumbCanvas.getContext('2d')
          if (thumbCtx) {
            thumbCtx.imageSmoothingQuality = 'high'
            thumbCtx.drawImage(canvas, 0, 0, thumbCanvas.width, thumbCanvas.height)
            const encodedThumb = await new Promise<Blob | null>((resolve) =>
              thumbCanvas.toBlob(resolve, 'image/webp', 0.86)
            )
            if (encodedThumb) thumb = await encodedThumb.arrayBuffer()
          }
        }

        const data = await encodeImageData(ctx.getImageData(0, 0, width, sliceHeight))
        pages.push({ data, width, height: sliceHeight })
      }

      if (pages.length < 2) throw new Error('Add at least one split bar')
      setProgress('Saving comic…')
      const created = await createSplitComic(item.id, pages, thumb)
      if (created) close(null)
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not split the image', 'error')
    } finally {
      bitmap?.close()
      setBusy(false)
      setProgress('')
    }
  }

  const barCount = cuts.length
  const guessNote = guessing
    ? 'Looking for panel gutters…'
    : method === 'gutters'
      ? `Placed ${barCount} bar${barCount === 1 ? '' : 's'} on detected panel gutters.`
      : method === 'even'
        ? 'No clear gutters, so the strip is split into equal pages.'
        : 'No gutters found. Add bars where the pages should break.'

  return (
    <Modal
      className="wide split-modal"
      title="Split into comic"
      subtitle={`${item.title} · ${item.width} × ${item.height}`}
      onClose={() => close(null)}
      footer={
        <>
          <span className="mono">
            {ranges.length} page{ranges.length === 1 ? '' : 's'}
          </span>
          <div className="grow" />
          <button
            className="btn btn-ghost"
            data-action="split-add-bar"
            onClick={addBar}
            disabled={busy || guessing}
            title="Add another split bar in the largest gap"
          >
            <Icon name="plus" size={14} /> Add bar
          </button>
          <button
            className="btn btn-ghost"
            data-action="split-reguess"
            onClick={() => void runGuess()}
            disabled={busy || guessing}
            title="Run the automatic gutter guess again"
          >
            <Icon name="wand" size={14} /> {guessing ? 'Guessing…' : 'Auto-guess'}
          </button>
          <button className="btn btn-ghost" onClick={() => close(null)} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            data-action="split-confirm"
            onClick={() => void confirm()}
            disabled={busy || guessing || !barCount}
          >
            <Icon name="check" size={14} />
            {busy ? progress || 'Splitting…' : 'Create comic'}
          </button>
        </>
      }
    >
      <div className="modal-body split-body">
        <div className="split-scroll" ref={scrollRef}>
          <div className="split-stage" ref={stageRef}>
            <img src={fileUrl(item.file)} alt="" draggable={false} />
            {cuts.map((cut, index) => (
              <div
                key={index}
                className={cx('split-bar', dragging === index && 'is-dragging')}
                style={{ top: `${(cut / item.height) * 100}%` }}
                data-cut={Math.round(cut)}
                title="Drag to move · double-click or × to remove"
                onPointerDown={(e) => beginDrag(e, index)}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onDoubleClick={() => removeBar(index)}
              >
                <span className="split-bar-line" />
                <span className="split-bar-grip">
                  <Icon name="more" size={12} />
                </span>
                <span className="split-bar-tag">{Math.round(cut)} px</span>
                <button
                  className="split-bar-remove"
                  title="Remove this split bar"
                  aria-label="Remove this split bar"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    removeBar(index)
                  }}
                >
                  <Icon name="x" size={10} />
                </button>
              </div>
            ))}
          </div>
        </div>

        <aside className="split-side">
          <div className="split-note">
            <Icon name="wand" size={14} />
            <span>{guessNote}</span>
          </div>

          <div className="eyebrow">Pages</div>
          <div className="split-pages">
            {ranges.map((range, index) => (
              <div className="split-page-row" key={index}>
                <span className="num">{index + 1}</span>
                <span>{Math.round(range.end - range.start)} px tall</span>
              </div>
            ))}
          </div>

          <div className="split-hint">
            <Icon name="layers" size={13} />
            <span>
              Drag a bar to move the cut, or use its × to remove it. The original image stays in
              your library; the new comic gets its tags.
            </span>
          </div>
        </aside>
      </div>
    </Modal>
  )
}
