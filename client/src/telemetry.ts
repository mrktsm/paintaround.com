/**
 * Usage telemetry (PostHog): page views and a few events, so we know whether and how the site is
 * used. Off unless the build has VITE_POSTHOG_PROJECT_TOKEN (its own PostHog organization, so it
 * doesn't share wikiracing's free allowance). No cookies (a random visitor ID in local storage),
 * no automatic click capture. Replay and canvas capture are separately configurable.
 */
import type { PostHog } from 'posthog-js';

const token = import.meta.env.VITE_POSTHOG_PROJECT_TOKEN as string | undefined;
/** Replays show the canvas (the whole place and its drawings are WebGL), on computers only: copying
 * it a few times a second would slow drawing on a phone, whose replays show the page without it. */
export const RECORD_CANVAS = !!token && import.meta.env.VITE_POSTHOG_REPLAY_ENABLED === 'true'
  && import.meta.env.VITE_POSTHOG_REPLAY_CANVAS === 'true'
  && typeof matchMedia !== 'undefined' && !matchMedia('(pointer: coarse)').matches;
let posthog: PostHog | undefined, started = false;
/** What happened before it was there. */
let before: [event: string, props: Record<string, string | number | boolean> | undefined, timestamp: Date][] = [];

/** Its library (a sixth of the site's code) comes once the page is up, or after this long if it never is. */
const WAIT_MS = 5000;
if (token) setTimeout(startTelemetry, WAIT_MS);

export function startTelemetry(): void {
  if (!token || started) return;
  started = true;
  import('posthog-js').then((library) => init(library.default, token), () => { before = []; }); // (a blocker may not let it in)
}

function init(library: PostHog, token: string): void {
  library.init(token, {
    api_host: (import.meta.env.VITE_POSTHOG_HOST as string | undefined) || 'https://us.i.posthog.com',
    persistence: 'localStorage',
    autocapture: false,
    capture_pageview: 'history_change',
    capture_pageleave: true,
    disable_session_recording: import.meta.env.VITE_POSTHOG_REPLAY_ENABLED !== 'true',
    enable_recording_console_log: false,
    session_recording: {
      maskAllInputs: true,
      captureCanvas: {
        recordCanvas: RECORD_CANVAS,
        canvasFps: 3,
      },
    },
    person_profiles: 'identified_only',
    respect_dnt: true,
  });
  posthog = library;
  for (const [event, props, timestamp] of before.splice(0)) posthog.capture(event, props, { timestamp });
}

/** One event (no-op without a token). Keep properties to what's needed: no drawing content. */
export function track(event: string, props?: Record<string, string | number | boolean>): void {
  if (posthog) posthog.capture(event, props);
  else if (token) before.push([event, props, new Date()]);
}
