import './auth.ts'; // takes the token out of the launch link's fragment before anything else runs
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { chatWindowRoom } from './chat-window.ts';
import { TitleBar } from './components/TitleBar.tsx';
import { PrefsProvider } from './i18n.tsx';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PrefsProvider>
      {!chatWindowRoom() && <TitleBar />}
      <App />
    </PrefsProvider>
  </StrictMode>,
);
