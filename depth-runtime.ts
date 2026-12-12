/**
 * Plain module (no React / JSX). Parcel React Refresh injects `$RefreshSig$` into
 * `content.tsx` class methods that contain async flows — that breaks in content scripts.
 */

// Match DOM <img> orientation: UNPACK_FLIP_Y_WEBGL + negated Y here was a double flip (180°).
const VS = [
  "#version 300 es",
  "in vec2 a_pos;",
  "out vec2 v_uv;",
  "void main() {",
  "  v_uv = vec2(a_pos.x * 0.5 + 0.5, a_pos.y * 0.5 + 0.5);",
  "  gl_Position = vec4(a_pos, 0.0, 1.0);",
  "}"
].join("\n")

const FS = [
  "#version 300 es",
  "precision highp float;",
  "uniform sampler2D u_color;",
  "uniform sampler2D u_depth;",
  "uniform float u_time;",
  "uniform float u_hasDepth;",
  "uniform vec2 u_parallax;",
  "in vec2 v_uv;",
  "out vec4 outColor;",
  "",
  "// Luminance-only: dFdx/dFdy edge depth caused strong watercolor-style smear with parallax.",
  "float pseudoDepth(vec2 uv) {",
  "  return dot(texture(u_color, uv).rgb, vec3(0.299, 0.587, 0.114));",
  "}",
  "",
  "float depthAt(vec2 uv) {",
  "  if (u_hasDepth > 0.5) {",
  "    return texture(u_depth, uv).r;",
  "  }",
  "  return pseudoDepth(uv);",
  "}",
  "",
  "void main() {",
  "  vec2 uv = v_uv;",
  "  float d = depthAt(uv);",
  "  float dn = d - 0.5;",
  "  vec2 wobble = vec2(",
  "    sin(u_time * 1.0 + dn * 1.4),",
  "    cos(u_time * 0.85 - dn * 1.2)",
  "  );",
  "  vec2 shift = dn * u_parallax * wobble;",
  "  vec2 uv2 = clamp(uv + shift, vec2(0.004), vec2(0.996));",
  "  outColor = texture(u_color, uv2);",
  "}"
].join("\n")

function compile(gl: WebGL2RenderingContext, type: number, src: string) {
  const sh = gl.createShader(type)
  if (!sh) return null
  gl.shaderSource(sh, src)
  gl.compileShader(sh)
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    console.warn("[mmfx] shader compile", gl.getShaderInfoLog(sh))
    gl.deleteShader(sh)
    return null
  }
  return sh
}

function createGlProgram(gl: WebGL2RenderingContext) {
  const vs = compile(gl, gl.VERTEX_SHADER, VS)
  const fs = compile(gl, gl.FRAGMENT_SHADER, FS)
  if (!vs || !fs) return null
  const p = gl.createProgram()
  if (!p) return null
  gl.attachShader(p, vs)
  gl.attachShader(p, fs)
  gl.linkProgram(p)
  gl.deleteShader(vs)
  gl.deleteShader(fs)
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    console.warn("[mmfx] program link", gl.getProgramInfoLog(p))
    gl.deleteProgram(p)
    return null
  }
  return p
}

function loadImage(url: string, withCors: boolean): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const im = new Image()
    if (withCors) im.crossOrigin = "anonymous"
    im.onload = () => resolve(im)
    im.onerror = () => reject(new Error("img load"))
    im.src = url
  })
}

async function loadImageBestEffort(url: string): Promise<HTMLImageElement> {
  try {
    return await loadImage(url, true)
  } catch {
    return loadImage(url, false)
  }
}

async function loadImageForWebGLTexture(
  url: string
): Promise<HTMLImageElement | null> {
  try {
    const r = await fetch(url, {
      mode: "cors",
      credentials: "omit",
      cache: "force-cache"
    })
    if (!r.ok) return null
    const blob = await r.blob()
    const objectUrl = URL.createObjectURL(blob)
    try {
      return await loadImage(objectUrl, false)
    } finally {
      URL.revokeObjectURL(objectUrl)
    }
  } catch {
    return null
  }
}

function configureTextureParams(gl: WebGL2RenderingContext, linear: boolean) {
  gl.texParameteri(
    gl.TEXTURE_2D,
    gl.TEXTURE_MIN_FILTER,
    linear ? gl.LINEAR : gl.NEAREST
  )
  gl.texParameteri(
    gl.TEXTURE_2D,
    gl.TEXTURE_MAG_FILTER,
    linear ? gl.LINEAR : gl.NEAREST
  )
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
}

function uploadTexture2D(
  gl: WebGL2RenderingContext,
  target: WebGLTexture | null,
  img: TexImageSource,
  linear: boolean
): boolean {
  if (!target) return false
  if (img instanceof HTMLImageElement) {
    if (img.naturalWidth < 1 || img.naturalHeight < 1) return false
  }
  gl.bindTexture(gl.TEXTURE_2D, target)
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
  configureTextureParams(gl, linear)
  while (gl.getError() !== gl.NO_ERROR) {
    /* drain */
  }
  try {
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img)
  } catch {
    return false
  }
  return gl.getError() === gl.NO_ERROR
}

async function loadImageBitmapForWebGL(
  url: string
): Promise<ImageBitmap | null> {
  try {
    const r = await fetch(url, {
      mode: "cors",
      credentials: "omit",
      cache: "force-cache"
    })
    if (!r.ok) return null
    const blob = await r.blob()
    return await createImageBitmap(blob)
  } catch {
    return null
  }
}

export type DepthMotionSource = {
  src: string
  depthSrc?: string
  widthPx: number
  heightPx: number
}

export type DepthMotionElements = {
  wrap: HTMLDivElement
  canvas: HTMLCanvasElement
  fallback: HTMLImageElement
}

/**
 * Starts WebGL depth motion; returns teardown. Safe to call teardown multiple times.
 */
export function attachDepthMotionGl(
  { wrap, canvas, fallback }: DepthMotionElements,
  { src, depthSrc, widthPx, heightPx }: DepthMotionSource,
  stillMounted: () => boolean
): () => void {
  const noop = () => {}

  let gl: WebGL2RenderingContext | null = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    premultipliedAlpha: false
  })
  if (!gl) {
    fallback.src = src
    fallback.hidden = false
    canvas.style.display = "none"
    return noop
  }

  let aborted = false

  const program = createGlProgram(gl)
  if (!program) {
    fallback.src = src
    fallback.hidden = false
    canvas.style.display = "none"
    return noop
  }

  const loc = {
    a_pos: gl.getAttribLocation(program, "a_pos"),
    u_color: gl.getUniformLocation(program, "u_color"),
    u_depth: gl.getUniformLocation(program, "u_depth"),
    u_time: gl.getUniformLocation(program, "u_time"),
    u_hasDepth: gl.getUniformLocation(program, "u_hasDepth"),
    u_parallax: gl.getUniformLocation(program, "u_parallax")
  }

  const vbo = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW
  )
  gl.enableVertexAttribArray(loc.a_pos)
  gl.vertexAttribPointer(loc.a_pos, 2, gl.FLOAT, false, 0, 0)

  const texColor = gl.createTexture()
  const texDepth = gl.createTexture()
  let hasDepthTex = false

  const resize = () => {
    if (!gl) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const w = Math.max(1, Math.floor(widthPx * dpr))
    const h = Math.max(1, Math.floor(heightPx * dpr))
    canvas.width = w
    canvas.height = h
    canvas.style.width = `${widthPx}px`
    canvas.style.height = `${heightPx}px`
    gl.viewport(0, 0, w, h)
  }

  resize()

  const startT = performance.now() / 1000
  let raf: number | null = null
  let intersecting = true

  const cancelRaf = () => {
    if (raf != null) {
      cancelAnimationFrame(raf)
      raf = null
    }
  }

  let colorReady = false

  const draw = (tSec: number) => {
    if (!gl || aborted || !colorReady) return
    gl.viewport(0, 0, canvas.width, canvas.height)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.STENCIL_TEST)
    gl.disable(gl.BLEND)
    gl.colorMask(true, true, true, true)
    gl.clearColor(0, 0, 0, 1)
    gl.clear(gl.COLOR_BUFFER_BIT)

    gl.useProgram(program)
    if (loc.u_time) gl.uniform1f(loc.u_time, tSec - startT)
    if (loc.u_hasDepth) gl.uniform1f(loc.u_hasDepth, hasDepthTex ? 1 : 0)
    const amp = 0.028
    if (loc.u_parallax) gl.uniform2f(loc.u_parallax, amp, amp * 0.92)

    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, texColor)
    if (loc.u_color) gl.uniform1i(loc.u_color, 0)

    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, texDepth)
    if (loc.u_depth) gl.uniform1i(loc.u_depth, 1)

    gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
    gl.enableVertexAttribArray(loc.a_pos)
    gl.vertexAttribPointer(loc.a_pos, 2, gl.FLOAT, false, 0, 0)
    gl.drawArrays(gl.TRIANGLES, 0, 6)
  }

  const tick = () => {
    if (aborted || !stillMounted()) {
      raf = null
      return
    }
    if (document.visibilityState === "hidden" || !intersecting) {
      raf = null
      return
    }
    draw(performance.now() / 1000)
    raf = requestAnimationFrame(tick)
  }

  const startRaf = () => {
    if (
      aborted ||
      !stillMounted() ||
      !colorReady ||
      document.visibilityState === "hidden" ||
      !intersecting ||
      raf != null
    ) {
      return
    }
    raf = requestAnimationFrame(tick)
  }

  const io = new IntersectionObserver(
    (entries) => {
      const e = entries[0]
      intersecting = e != null ? e.isIntersecting : true
      if (!intersecting) cancelRaf()
      else startRaf()
    },
    { root: null, threshold: 0, rootMargin: "200px 0px" }
  )
  io.observe(wrap)

  const onVis = () => {
    if (document.visibilityState === "visible") startRaf()
    else cancelRaf()
  }
  document.addEventListener("visibilitychange", onVis)

  const onResize = () => {
    resize()
  }
  window.addEventListener("resize", onResize)

  void (async () => {
    const useFallbackOnly = () => {
      if (aborted || !stillMounted()) return
      colorReady = false
      canvas.style.display = "none"
      fallback.src = src
      fallback.hidden = false
    }

    try {
      let colorImg: HTMLImageElement | null = null
      try {
        colorImg = await loadImageBestEffort(src)
      } catch {
        colorImg = null
      }

      if (aborted || !stillMounted()) return

      let uploaded =
        colorImg != null && uploadTexture2D(gl, texColor, colorImg, true)

      if (!uploaded) {
        const fetched = await loadImageForWebGLTexture(src)
        if (aborted || !stillMounted()) return
        if (fetched) {
          uploaded = uploadTexture2D(gl, texColor, fetched, true)
        }
      }

      if (!uploaded) {
        const bmp = await loadImageBitmapForWebGL(src)
        if (aborted || !stillMounted()) return
        if (bmp) {
          uploaded = uploadTexture2D(gl, texColor, bmp, true)
          bmp.close()
        }
      }

      if (!uploaded) {
        useFallbackOnly()
        return
      }

      if (depthSrc) {
        try {
          let depthImg: HTMLImageElement | null = null
          try {
            depthImg = await loadImageBestEffort(depthSrc)
          } catch {
            depthImg = null
          }
          if (aborted || !stillMounted()) return
          if (depthImg && uploadTexture2D(gl, texDepth, depthImg, true)) {
            hasDepthTex = true
          } else {
            const d2 = await loadImageForWebGLTexture(depthSrc)
            if (aborted || !stillMounted()) return
            if (d2 && uploadTexture2D(gl, texDepth, d2, true)) {
              hasDepthTex = true
            } else {
              const db = await loadImageBitmapForWebGL(depthSrc)
              if (aborted || !stillMounted()) return
              if (db && uploadTexture2D(gl, texDepth, db, true)) {
                hasDepthTex = true
                db.close()
              } else {
                hasDepthTex = false
              }
            }
          }
        } catch {
          hasDepthTex = false
        }
      }

      if (aborted || !stillMounted()) return

      colorReady = true
      fallback.hidden = true
      canvas.style.display = "block"
      draw(performance.now() / 1000)
      startRaf()
    } catch {
      useFallbackOnly()
    }
  })()

  return () => {
    aborted = true
    cancelRaf()
    io.disconnect()
    document.removeEventListener("visibilitychange", onVis)
    window.removeEventListener("resize", onResize)
    if (gl) {
      if (texColor) gl.deleteTexture(texColor)
      if (texDepth) gl.deleteTexture(texDepth)
      if (vbo) gl.deleteBuffer(vbo)
      gl.deleteProgram(program)
    }
    gl = null
  }
}
