import { defineConfig } from 'vite'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { fileURLToPath } from 'node:url'

const mailRoot = fileURLToPath(new URL('.', import.meta.url))

export default defineConfig({
  root: mailRoot,
  plugins: [svelte()],
  server: { host: '127.0.0.1', port: 4177, strictPort: true },
  preview: { host: '127.0.0.1', port: 4177, strictPort: true },
  build: { outDir: 'dist', emptyOutDir: true },
})
