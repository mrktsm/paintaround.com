/**
 * Experiment: ?depth=<variant> uses another depth for a place where it has one, everywhere 3D is
 * used: the dive (dive-<variant>.f32), the paint's surface (distance-<variant>.f32) and the opaque
 * paint's light baked from it (opaque-<variant>.png). ?depth=0 back to the usual. Remembered.
 *   straight: research/deep-brush/straighten_depth.py
 *   moge2:    MoGe-2 (MIT) on 20 camera views, joined (research/deep-brush/trial_depth.py)
 */
const KEY = 'paintaround-dive-depth';
const flag = typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('depth');
if (flag !== null) { try { if (flag === '0') localStorage.removeItem(KEY); else localStorage.setItem(KEY, flag); } catch { /* private mode */ } }
export const DEPTH_VARIANT: string | null = (() => { try { return localStorage.getItem(KEY); } catch { return null; } })();
