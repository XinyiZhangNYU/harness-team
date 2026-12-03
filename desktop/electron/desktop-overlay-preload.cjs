'use strict';
// Preload of the desktop control overlay (desktop-overlay.cjs). The page has no script of its own: this fills in the
// text and the accent color, makes the text clickable while the pointer is over it, and a click stops desktop control.
// Nothing is exposed to the page.
const { ipcRenderer } = require('electron');

const HEX = /^#[0-9a-f]{6}$/i;

ipcRenderer.on('overlay:update', (_event, p) => {
  const apply = () => {
    const root = document.documentElement;
    if (p && HEX.test(String(p.accent))) root.style.setProperty('--accent', p.accent);
    if (p && HEX.test(String(p.accentText))) root.style.setProperty('--accent-text', p.accentText);
    const what = document.querySelector('.what');
    const key = document.querySelector('.key');
    if (what) what.textContent = String((p && p.what) || '');
    if (key) key.textContent = String((p && p.key) || '');
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply, { once: true });
  else apply();
});

window.addEventListener('DOMContentLoaded', () => {
  const pill = document.querySelector('.pill');
  if (!pill) return;
  pill.addEventListener('mouseenter', () => ipcRenderer.send('overlay:interactive', true));
  pill.addEventListener('mouseleave', () => ipcRenderer.send('overlay:interactive', false));
  pill.addEventListener('click', () => ipcRenderer.send('overlay:stop'));
});
