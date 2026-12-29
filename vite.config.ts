import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { existsSync, readFileSync } from 'node:fs'

const RELAY_PORT = process.env.RELAY_PORT ?? 8787

// Dev: the photos and 3D files aren't in the repository. What isn't on this machine comes from the site, and so
// does the 3D of a place whose files here are an older set (its light, named in paint-materials.json, isn't here).
const PUBLIC = new URL('./client/public/', import.meta.url).pathname
const materials = JSON.parse(readFileSync(new URL('./client/src/data/paint-materials.json', import.meta.url), 'utf8')) as Record<string, { surface: string } | undefined>
function isHere(url: string): boolean {
  const path = decodeURIComponent(url.split('?')[0])
  const id = path.match(/^\/deep-layers\/([^/]+)\//)?.[1]
  return existsSync(PUBLIC + path.slice(1)) && (!id || !materials[id] || existsSync(`${PUBLIC}deep-layers/${id}/${materials[id].surface}`))
}
const fromSite = { target: 'https://paintaround.com', changeOrigin: true, bypass: (req: { url?: string }) => (isHere(req.url ?? '') ? req.url : undefined) }

// https://vite.dev/config/
export default defineConfig({
  root: 'client',
  plugins: [react()],
  build: { outDir: '../dist', emptyOutDir: true },
  server: {
    fs: { allow: ['..'] }, // shared/
    proxy: {
      '/deep-layers': fromSite,
      '/panorama-pool': fromSite,
      // live drawing server (npm run server); production gets the same path via Caddy
      '/ws': { target: `ws://127.0.0.1:${RELAY_PORT}`, ws: true },
      '/api': { target: `http://127.0.0.1:${RELAY_PORT}` },
    },
  },
})
