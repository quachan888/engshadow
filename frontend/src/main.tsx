import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Route, Routes } from 'react-router-dom'
import './index.css'
import Library from './pages/Library'
import Player from './pages/Player'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<Library />} />
        <Route path="/v/:id" element={<Player />} />
      </Routes>
    </BrowserRouter>
  </StrictMode>,
)
