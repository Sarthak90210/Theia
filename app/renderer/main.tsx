import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import { TitleBar } from './TitleBar.tsx'
import { watchSlowFrames } from './slow-frames.ts'

watchSlowFrames((ms, detail) => void window.photos.reportSlowFrame(ms, detail).catch(() => {}))

createRoot(document.getElementById('root')!).render(
  <>
    <TitleBar />
    <App />
  </>,
)
