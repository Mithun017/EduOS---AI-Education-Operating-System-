import { createLogger, defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const baseLogger = createLogger()
let lastBackendNoticeAt = 0

const customLogger = {
  ...baseLogger,
  error(msg: string, options?: Parameters<typeof baseLogger.error>[1]) {
    if (
      msg.includes('http proxy error') &&
      (msg.includes('ECONNREFUSED') || msg.includes('ECONNRESET') || msg.includes('ECONNABORTED') || msg.includes('ETIMEDOUT'))
    ) {
      const now = Date.now()
      if (now - lastBackendNoticeAt > 5000) {
        lastBackendNoticeAt = now
        baseLogger.info('[vite] Waiting for backend at http://127.0.0.1:8000 to accept connections...', {
          timestamp: true,
        })
      }
      return
    }
    baseLogger.error(msg, options)
  },
}

const createHttpProxyErrorHandler = () => (proxy: any) => {
  proxy.on('error', (err: any, _req: any, res: any) => {
    if (res && !res.headersSent && typeof res.writeHead === 'function') {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Backend starting up', code: err?.code }))
    }
  })
}

const createWsProxyErrorHandler = () => (proxy: any) => {
  proxy.on('error', (_err: any) => {
  })
}

export default defineConfig({
  customLogger,
  plugins: [react()],
  server: {
    host: true,
    allowedHosts: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
        timeout: 120000,
        proxyTimeout: 120000,
        configure: createHttpProxyErrorHandler(),
      },
      '/ws': {
        target: 'ws://127.0.0.1:8000',
        ws: true,
        changeOrigin: true,
        configure: createWsProxyErrorHandler(),
      },
    },
  },
  preview: {
    host: true,
    allowedHosts: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
        timeout: 120000,
        proxyTimeout: 120000,
        configure: createHttpProxyErrorHandler(),
      },
      '/ws': {
        target: 'ws://127.0.0.1:8000',
        ws: true,
        changeOrigin: true,
        configure: createWsProxyErrorHandler(),
      },
    },
  },
})
