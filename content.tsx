import type {
  PlasmoCSConfig,
  PlasmoCSUIProps,
  PlasmoGetOverlayAnchor,
  PlasmoGetStyle
} from "plasmo"
import { Component, createElement, createRef } from "react"
import { createRoot } from "react-dom/client"

import { attachDepthMotionGl } from "./depth-runtime"

// -----------------------------------------------------------------------------
// Plasmo: run everywhere while testing (narrow `matches` before store submit).
// -----------------------------------------------------------------------------
export const config: PlasmoCSConfig = {
  matches: ["<all_urls>"],
  run_at: "document_idle"
}

const PANEL_MIN = 300
const HOST_ATTR = "data-mmfx-panel-host"
const REPLACED_ATTR = "data-mmfx-replaced"
const MOUNTED_ATTR = "data-mmfx-react-mounted"

const SHADOW_BASE_CSS = `
  :host {
    display: block;
    width: 100%;
    height: 100%;
    box-sizing: border-box;
  }
  .mmfx-root { font-family: system-ui, sans-serif; }
  .mmfx-stack {
    position: relative;
    width: 100%;
    height: 100%;
  }
  .mmfx-fallback {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: fill;
    pointer-events: none;
    z-index: 0;
  }
  .mmfx-canvas {
    position: absolute;
    inset: 0;
    display: block;
    width: 100%;
    height: 100%;
    z-index: 1;
    pointer-events: none;
  }
`

type DepthMotionPanelProps = {
  src: string
  /** Backend: grayscale depth map URL (R = nearer ~1, farther ~0). Optional. */
  depthSrc?: string
  widthPx: number
  heightPx: number
}

/**
 * Class component + WebGL in `depth-runtime.ts`: Parcel React Refresh injects
 * `$RefreshSig$` into `content.tsx` when async / refreshable code lives here — that
 * global is missing in extension content scripts and crashes the page overlay.
 */
class DepthMotionPanel extends Component<DepthMotionPanelProps> {
  private wrapRef = createRef<HTMLDivElement>()
  private canvasRef = createRef<HTMLCanvasElement>()
  private fallbackRef = createRef<HTMLImageElement>()
  private mountGeneration = 0
  private teardownGl: (() => void) | null = null

  componentDidMount() {
    this.startWebGL()
  }

  componentDidUpdate(prevProps: DepthMotionPanelProps) {
    const p = this.props
    if (
      prevProps.src !== p.src ||
      prevProps.depthSrc !== p.depthSrc ||
      prevProps.widthPx !== p.widthPx ||
      prevProps.heightPx !== p.heightPx
    ) {
      this.teardownGl?.()
      this.teardownGl = null
      this.startWebGL()
    }
  }

  componentWillUnmount() {
    this.teardownGl?.()
    this.teardownGl = null
  }

  private startWebGL() {
    const wrap = this.wrapRef.current
    const canvas = this.canvasRef.current
    const fallback = this.fallbackRef.current
    if (!wrap || !canvas || !fallback) return

    const { src, depthSrc, widthPx, heightPx } = this.props
    const gen = ++this.mountGeneration
    const stillMounted = () => gen === this.mountGeneration

    this.teardownGl = attachDepthMotionGl(
      { wrap, canvas, fallback },
      { src, depthSrc, widthPx, heightPx },
      stillMounted
    )
  }

  render() {
    const { widthPx, heightPx, src } = this.props
    return (
      <div
        ref={this.wrapRef}
        className="mmfx-root"
        style={{
          position: "relative",
          width: widthPx,
          height: heightPx,
          maxWidth: "100%",
          overflow: "hidden",
          boxSizing: "border-box"
        }}>
        <div className="mmfx-stack">
          <img
            ref={this.fallbackRef}
            className="mmfx-fallback"
            src={src}
            alt=""
            draggable={false}
          />
          <canvas
            ref={this.canvasRef}
            className="mmfx-canvas"
            style={{ display: "none" }}
            aria-hidden
          />
        </div>
      </div>
    )
  }
}

function readPx(computed: string): number {
  const n = parseFloat(computed)
  return Number.isFinite(n) ? n : 0
}

function intrinsicDimsFromAttributes(img: HTMLImageElement): {
  w: number
  h: number
} {
  const aw = parseInt(img.getAttribute("width") ?? "", 10)
  const ah = parseInt(img.getAttribute("height") ?? "", 10)
  return {
    w: Number.isFinite(aw) ? aw : 0,
    h: Number.isFinite(ah) ? ah : 0
  }
}

function isCandidatePanel(img: HTMLImageElement): boolean {
  const nw = img.naturalWidth
  const nh = img.naturalHeight
  const ow = img.offsetWidth
  const oh = img.offsetHeight
  const { w: aw, h: ah } = intrinsicDimsFromAttributes(img)

  const fromNatural = nw > PANEL_MIN && nh > PANEL_MIN
  const fromLayout = ow > PANEL_MIN && oh > PANEL_MIN
  const fromAttrs = aw > PANEL_MIN && ah > PANEL_MIN
  return fromNatural || fromLayout || fromAttrs
}

function mountMotionPanelHost(host: HTMLElement) {
  if (host.getAttribute(MOUNTED_ATTR)) return

  const src = host.dataset.mmfxSrc ?? ""
  const widthPx = Number(host.dataset.mmfxWidth)
  const heightPx = Number(host.dataset.mmfxHeight)
  const depthSrc = host.dataset.mmfxDepthSrc?.trim() || undefined
  if (!src || !Number.isFinite(widthPx) || !Number.isFinite(heightPx)) return

  host.setAttribute(MOUNTED_ATTR, "1")

  const shadow = host.attachShadow({ mode: "open" })
  const sheet = document.createElement("style")
  sheet.textContent = SHADOW_BASE_CSS
  shadow.appendChild(sheet)

  const app = document.createElement("div")
  app.style.cssText = "width:100%;height:100%;"
  shadow.appendChild(app)

  createRoot(app).render(
    createElement(DepthMotionPanel, { src, depthSrc, widthPx, heightPx })
  )
}

function mountAllPendingHosts() {
  document.querySelectorAll<HTMLElement>(`[${HOST_ATTR}]`).forEach((host) => {
    if (!host.getAttribute(MOUNTED_ATTR)) {
      mountMotionPanelHost(host)
    }
  })
}

/**
 * Hides each qualifying <img>, inserts a same-size placeholder after it, and stores
 * props on the host for React. Idempotent per image.
 *
 * Backend hook: set `data-mmfx-depth-src` on the host before mount (or re-inject) to use
 * a real depth map from your Python pipeline (grayscale PNG/WebP, near = bright).
 */
function scanAndInjectPanels(): void {
  const imgs = Array.from(document.querySelectorAll("img"))

  for (const img of imgs) {
    if (!(img instanceof HTMLImageElement)) continue
    if (img.hasAttribute(REPLACED_ATTR)) continue
    if (!isCandidatePanel(img)) continue

    const cs = window.getComputedStyle(img)
    const marginTop = readPx(cs.marginTop)
    const marginBottom = readPx(cs.marginBottom)

    let widthPx = img.offsetWidth
    let heightPx = img.offsetHeight
    if (widthPx <= 0 || heightPx <= 0) {
      const { w: aw, h: ah } = intrinsicDimsFromAttributes(img)
      if (aw > 0 && ah > 0) {
        widthPx = aw
        heightPx = ah
      }
    }
    if (widthPx <= 0 || heightPx <= 0) continue

    img.setAttribute(REPLACED_ATTR, "1")
    img.style.display = "none"

    const host = document.createElement("div")
    host.setAttribute(HOST_ATTR, "1")
    host.dataset.mmfxSrc = img.currentSrc || img.src
    host.dataset.mmfxWidth = String(widthPx)
    host.dataset.mmfxHeight = String(heightPx)
    // Python: host.dataset.mmfxDepthSrc = "https://cdn.../panel123_depth.png"
    host.style.display = "block"
    host.style.width = `${widthPx}px`
    host.style.height = `${heightPx}px`
    host.style.marginTop = `${marginTop}px`
    host.style.marginBottom = `${marginBottom}px`
    host.style.boxSizing = "border-box"
    host.style.position = "relative"

    img.insertAdjacentElement("afterend", host)
    mountMotionPanelHost(host)
  }

  mountAllPendingHosts()
}

let scanScheduled = false
function scheduleScan() {
  if (scanScheduled) return
  scanScheduled = true
  requestAnimationFrame(() => {
    scanScheduled = false
    try {
      scanAndInjectPanels()
    } catch {
      /* ignore */
    }
  })
}

let engineStarted = false

function startPanelEngine() {
  if (engineStarted) return
  engineStarted = true

  scheduleScan()

  const mo = new MutationObserver(() => scheduleScan())
  mo.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src", "srcset", "loading", "class", "style"]
  })

  window.addEventListener("load", scheduleScan, { capture: true })
  window.addEventListener("resize", scheduleScan)
  document.addEventListener(
    "load",
    (e) => {
      if (e.target instanceof HTMLImageElement) scheduleScan()
    },
    true
  )

  let idleTries = 0
  const idleId = window.setInterval(() => {
    scheduleScan()
    idleTries += 1
    if (idleTries >= 30) window.clearInterval(idleId)
  }, 500)
}

export const getOverlayAnchor: PlasmoGetOverlayAnchor = () => document.body

export const getStyle: PlasmoGetStyle = () => {
  const s = document.createElement("style")
  s.textContent = `
    :host {
      all: initial;
      display: block !important;
      position: fixed !important;
      left: 0 !important;
      top: 0 !important;
      width: 0 !important;
      height: 0 !important;
      margin: 0 !important;
      padding: 0 !important;
      overflow: hidden !important;
      pointer-events: none !important;
      z-index: 2147483646;
    }
  `
  return s
}

/** Class component: avoid React Refresh `$RefreshSig$` in content scripts (see DepthMotionPanel). */
class Bootstrap extends Component<PlasmoCSUIProps> {
  componentDidMount() {
    startPanelEngine()
  }

  render() {
    return null
  }
}

export default Bootstrap
