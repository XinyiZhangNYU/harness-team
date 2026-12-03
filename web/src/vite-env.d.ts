/// <reference types="vite/client" />

interface Window {
  /** Present only inside the Harness Team desktop shell (desktop/electron/preload.cjs). */
  harnessDesktop?: {
    /** Native folder dialog; resolves to the chosen directory, or null when cancelled. */
    pickFolder(defaultPath?: string): Promise<string | null>;
    /**
     * Opens an attached file with its default program, or shows it in its folder. Programs, scripts and pages are
     * only shown in the folder (`revealed: true`). Absent in shells built before attachments.
     */
    attachment?(
      action: 'open' | 'reveal',
      ref: { roomId: string; id: string; name: string },
    ): Promise<{ ok: true; revealed: boolean } | { ok: false; error: 'denied' | 'missing' }>;
    /** Same as `attachment`, for a file a member cited by absolute path (absent in shells built before 0.12.4). */
    localFile?(action: 'open' | 'reveal', path: string): Promise<{ ok: true; revealed: boolean } | { ok: false; error: 'denied' | 'missing' }>;
    /** Right-click menu of a cited file (absent in older shells); `attach` = the user chose to attach it to the message. */
    localFileMenu?(
      path: string,
      line: number | null,
    ): Promise<{ ok: true; revealed?: boolean; attach?: { name: string; data: Uint8Array } } | { ok: false; error: 'denied' | 'missing' | 'failed' }>;
    /** The application menu (absent in shells built before it). Height of the title bar the page draws; 0 = none. */
    titleBarHeight?: number;
    browserLayout?(layout: { roomId: string; bounds: { x: number; y: number; width: number; height: number } | null } | null): void;
    /** Opens a chat in a window of its own. */
    openChatWindow?(roomId: string): Promise<boolean>;
    browserAction?(roomId: string, action: 'open' | 'new' | 'select' | 'close' | 'navigate' | 'reload' | 'back' | 'annotate' | 'annotate-stop' | 'annotate-reset' | 'annotate-unpin', value?: string): Promise<import('../../shared/protocol.ts').EmbeddedBrowserState>;
    onBrowserState?(listener: (state: import('../../shared/protocol.ts').EmbeddedBrowserState) => void): () => void;
    onBrowserReveal?(listener: (roomId: string) => void): () => void;
    onBrowserAnnotation?(listener: (event: import('../../shared/protocol.ts').BrowserAnnotationEvent) => void): () => void;
    /** Menu commands for the page (see desktop/electron/menu.cjs); returns the unsubscribe function. */
    onCommand?(listener: (id: string, arg: string | null) => void): () => void;
    /** What the menu lists: chats in sidebar order, the open one, its project folder, the UI language. */
    setMenuState?(state: { rooms: { id: string; name: string }[]; currentRoomId: string | null; folder: string | null; lang: string }): void;
    /** Opens the application menu at (x, y) in page pixels (the title bar's ☰). */
    showMenu?(x: number, y: number): void;
    /** Colors of the window buttons drawn over the title bar, as #rrggbb. */
    setTitleBarColors?(color: string, symbolColor: string): void;
    /** The app's accent color and the text on it, as #rrggbb, for the desktop control overlay (absent in older shells). */
    setAccentColors?(accent: string, accentText: string): void;
    /** The shell shows its own desktop control overlay with a stop (absent in older shells and the browser). */
    desktopOverlay?: boolean;
    /** Settings → keep the computer awake while members work (absent in older shells). */
    getKeepAwake?(): Promise<boolean | null>;
    setKeepAwake?(on: boolean): Promise<boolean | null>;
    /** Settings → remote: keep the computer awake while a paired device is connected (absent in older shells). */
    getRemoteKeepAwake?(): Promise<boolean | null>;
    setRemoteKeepAwake?(on: boolean): Promise<boolean | null>;
    /** Settings → automatic updates (absent in older shells; null where the shell does not update itself). */
    getAutoUpdate?(): Promise<boolean | null>;
    setAutoUpdate?(on: boolean): Promise<boolean | null>;
    /** Settings → close the window to the tray (absent in older shells; null where the shell does not offer it). */
    getCloseToTray?(): Promise<boolean | null>;
    setCloseToTray?(on: boolean): Promise<boolean | null>;
    /** Settings → open at login (absent in older shells; null where the shell does not offer it). */
    getOpenAtLogin?(): Promise<boolean | null>;
    setOpenAtLogin?(on: boolean): Promise<boolean | null>;
    /** In-app updates (installed Windows app; absent in older shells, null state where it does not update itself). */
    getUpdate?(): Promise<DesktopUpdate | null>;
    onUpdate?(listener: (state: DesktopUpdate) => void): () => void;
    updateAction?(action: 'download' | 'restart' | 'check'): void;
  };
}

interface DesktopUpdate {
  state: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'error';
  version?: string;
  percent?: number;
  error?: string;
}
