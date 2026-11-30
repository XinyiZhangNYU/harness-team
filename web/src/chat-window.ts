/**
 * A chat in a window of its own: the same page on `/?chat=<id>`, showing that chat alone (no chat list, no title bar of
 * the page's, no built-in browser; the application menu stays the main window's).
 */
const solo = (() => {
  try {
    return new URLSearchParams(location.search).get('chat') || null;
  } catch {
    return null;
  }
})();

/** The chat this window shows alone; null in the main window. */
export function chatWindowRoom(): string | null {
  return solo;
}

/** Opens a chat in a window of its own: the desktop app's (one per chat), else a browser window or tab. */
export function openChatWindow(roomId: string): void {
  const desktop = window.harnessDesktop;
  if (desktop?.openChatWindow) {
    void desktop.openChatWindow(roomId);
    return;
  }
  window.open(`/?chat=${encodeURIComponent(roomId)}`, `ht-chat-${roomId}`);
}
