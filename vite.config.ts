import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

const apiPort = process.env.PORT ?? loadEnv('development', process.cwd(), 'PORT').PORT ?? 3320

export default defineConfig({
  root: 'client',
  plugins: [react()],
  build: {
    outDir: '../dist/client',
    emptyOutDir: true,
  },
  server: {
    host: process.env.CREWDESK_VITE_HOST ?? 'localhost',
    port: Number(process.env.CREWDESK_VITE_PORT ?? 5180),
    strictPort: Boolean(process.env.CREWDESK_VITE_PORT),
    proxy: {
      '/api/voice/socket': {
        target: `http://127.0.0.1:${apiPort}`,
        ws: true,
      },
      '/api': {
        target: `http://127.0.0.1:${apiPort}`,
      },
    },
  },
})
