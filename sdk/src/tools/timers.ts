/**
 * Lets a Node or Bun process exit while the timer is pending. Browsers and React Native return a
 * number, and have no process to keep alive.
 */
export function unrefTimer(handle: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> {
  if (typeof handle === "object") {
    (handle as { unref?: () => void }).unref?.();
  }
  return handle;
}
