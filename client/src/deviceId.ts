const DEVICE_ID_KEY = 'streetview_device_id';

/**
 * A random id this browser keeps: picks your cursor colour, and is sent when joining a place so the
 * server can later tell whether a shared link was opened by someone who drew there (it keeps it only
 * scrambled). It says nothing about the person; clearing the site's data makes a new one.
 */
function getOrCreateDeviceId(): string {
  let id: string | null = null;
  try { id = localStorage.getItem(DEVICE_ID_KEY); } catch { /* storage is blocked: one for this visit */ }
  if (!id) {
    // crypto.randomUUID only exists on secure (HTTPS/localhost) pages — fall back so the app
    // never crashes on plain HTTP
    id = typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) =>
        (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16));
    try { localStorage.setItem(DEVICE_ID_KEY, id); } catch { /* the same */ }
  }
  return id;
}

export const deviceId = getOrCreateDeviceId();
