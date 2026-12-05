/**
 * Usage telemetry (PostHog): page views and a few events, so we know whether and how the site is
 * used. Off unless the build has VITE_POSTHOG_PROJECT_TOKEN (its own PostHog organization, so it
 * doesn't share wikiracing's free allowance). No cookies (a random visitor ID in local storage),
 * no session recordings, no automatic click capture. Described in the privacy policy.
 */
import posthog from 'posthog-js';

const token = import.meta.env.VITE_POSTHOG_PROJECT_TOKEN as string | undefined;
let on = false;

export function initTelemetry(): void {
  if (!token || on || typeof window === 'undefined') return;
  posthog.init(token, {
    api_host: (import.meta.env.VITE_POSTHOG_HOST as string | undefined) || 'https://us.i.posthog.com',
    persistence: 'localStorage',
    autocapture: false,
    capture_pageview: 'history_change',
    capture_pageleave: true,
    disable_session_recording: true,
    person_profiles: 'identified_only',
    respect_dnt: true,
  });
  on = true;
}

/** One event (no-op without a token). Keep properties to what's needed: no drawing content. */
export function track(event: string, props?: Record<string, string | number | boolean>): void {
  if (on) posthog.capture(event, props);
}
