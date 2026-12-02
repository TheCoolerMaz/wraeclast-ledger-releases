// Clipboard writes shared by the item cards and the Character tab. The app writes the clipboard on the
// user's Ctrl+C or a click and reads it only from a paste event.

/** Puts text on the clipboard: the Clipboard API, else a copy command (WebKit without the API). */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const onCopy = (e: ClipboardEvent) => {
      e.clipboardData?.setData("text/plain", text);
      e.preventDefault();
    };
    document.addEventListener("copy", onCopy);
    try {
      return document.execCommand("copy");
    } finally {
      document.removeEventListener("copy", onCopy);
    }
  }
}

/** Ctrl+C belongs to the page when text is selected or a field has focus. */
export function ownCtrlC(): boolean {
  const a = document.activeElement;
  if (
    a &&
    (a.tagName === "INPUT" ||
      a.tagName === "TEXTAREA" ||
      a.tagName === "SELECT" ||
      (a as HTMLElement).isContentEditable)
  )
    return true;
  return (window.getSelection()?.toString() ?? "") !== "";
}

/** Ctrl+C (or Ctrl+Alt+C, as the game takes both), not repeated. */
export const isCopyKey = (e: KeyboardEvent) =>
  (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.repeat && e.key.toLowerCase() === "c";
