import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    build: { rollupOptions: { input: {
      index: resolve('src/main/index.ts'),
      'report-worker': resolve('src/main/report-worker.ts')
    } } }
  },
  preload: {},
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      port: Number(process.env.SHOP_MULTI_OPEN_RENDERER_PORT || '5173'),
      strictPort: true
    }
  }
})
