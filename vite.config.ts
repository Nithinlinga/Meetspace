import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': {
        target: process.env.SIGNAL_SERVER_URL?.replace(/^ws/, 'http') ?? 'http://localhost:3001',
      },
      '/signal': {
        target: process.env.SIGNAL_SERVER_URL ?? 'ws://localhost:3001',
        ws: true,
      },
    },
  },
})
