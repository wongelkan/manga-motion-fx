# manga-motion-fx

A Chrome extension that brings still manga and comic panels to life. It finds panel images on any page and swaps each one for a WebGL canvas that animates the art with a subtle depth-based parallax "breathing" effect.

**Stack:** TypeScript, React, WebGL2 / GLSL, Plasmo (Chrome Manifest V3)

## How it works

- **Panel detection** (`content.tsx`): a content script scans the page for images large enough to be panels (300px or more), and a `MutationObserver` rescans whenever the page adds new images, as infinite-scroll readers do.
- **Isolation:** each panel is replaced by a host element with its own **Shadow DOM** and a React component, so the extension's styles can't clash with the site's and the site's can't break the effect.
- **Rendering** (`depth-runtime.ts`): a WebGL2 program draws the panel as a texture. The fragment shader offsets each pixel's UV coordinates by its depth, using a time-varying wobble, which gives near and far parts of the image different motion (parallax). If no depth map is supplied, it estimates depth from luminance.
- **Robustness:** the original `<img>` stays underneath as a fallback if WebGL or cross-origin image loading fails. A mount-generation counter discards async image loads that finish after the component has re-rendered or unmounted. Animation runs on `requestAnimationFrame` and is torn down on unmount.

## Run it

```sh
npm install
npm run dev
```

Then in Chrome, open `chrome://extensions`, enable Developer mode, choose "Load unpacked", and select `build/chrome-mv3-dev`.

## Status

Prototype. The renderer already accepts a real grayscale depth map (`depthSrc`) for a future depth-generation backend; until that exists it uses the luminance estimate. The content script currently runs on all URLs for testing.
