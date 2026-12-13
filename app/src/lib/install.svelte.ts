// Installing Playerr to the Home Screen (it's a PWA: public/manifest.webmanifest
// plus the service worker). Chromium browsers fire `beforeinstallprompt`, which
// we keep so a button can open the browser's own install dialog. Safari has no
// such event: on iPhone and iPad the page explains Share → Add to Home Screen.
// The event can fire before any component mounts, so main.ts imports this first.

interface InstallPromptEvent extends Event { prompt(): Promise<void>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> }

const DISMISS_KEY = "playerr.install.dismissed";
const DISMISS_DAYS = 60;

const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
/** iPhone, iPod and iPad (iPadOS reports itself as a Mac with touch). */
export const isIos = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && typeof navigator !== "undefined" && navigator.maxTouchPoints > 1);
export const isAndroid = /Android/.test(ua);
/** Safari proper on iOS: third-party iOS browsers add their own token (CriOS, FxiOS, EdgiOS…). */
export const isIosSafari = isIos && /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA|Instagram|FBAN|FBAV|Line\//.test(ua);

function standaloneNow() {
  if (typeof window === "undefined") return false;
  return matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

function dismissedNow() {
  try {
    const at = Number(localStorage.getItem(DISMISS_KEY) ?? 0);
    return !!at && Date.now() - at < DISMISS_DAYS * 86_400_000;
  } catch { return false; }
}

export const install = $state({
  /** Running as the installed app. */
  standalone: standaloneNow(),
  /** The browser's install dialog is available (Chromium). */
  canPrompt: false,
  dismissed: dismissedNow(),
});

let deferred: InstallPromptEvent | null = null;
if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); deferred = e as InstallPromptEvent; install.canPrompt = true; });
  window.addEventListener("appinstalled", () => { deferred = null; install.canPrompt = false; install.dismissed = true; });
  matchMedia("(display-mode: standalone)").addEventListener?.("change", () => { install.standalone = standaloneNow(); });
}

/** Worth offering here: a phone or tablet (or any browser with an install dialog), not already installed. */
export function offerInstall() {
  return !install.standalone && (install.canPrompt || isIos || isAndroid);
}

/** Opens the browser's install dialog; false if there isn't one (show the steps instead). */
export async function promptInstall(): Promise<boolean> {
  if (!deferred) return false;
  const e = deferred;
  deferred = null; install.canPrompt = false;
  await e.prompt();
  const { outcome } = await e.userChoice.catch(() => ({ outcome: "dismissed" as const }));
  if (outcome === "accepted") install.dismissed = true;
  return true;
}

export function dismissInstall() {
  install.dismissed = true;
  try { localStorage.setItem(DISMISS_KEY, String(Date.now())); } catch { /* private mode */ }
}
