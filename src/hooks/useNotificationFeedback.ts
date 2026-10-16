import { useCallback, useEffect, useRef, useState } from 'react';
// Type-only on purpose: the DOM's own `Notification` (desktop alerts) is used
// below, and a value import of the same name would shadow it.
import type { Notification as CrmNotification } from '../types';

/**
 * ============================================================================
 * NOTIFICATION FEEDBACK: SOUND, MUTE, DESKTOP ALERTS
 * ============================================================================
 * Kept out of the navbar so the bell stays a rendering concern and this logic
 * can be reasoned about on its own.
 *
 * Three rules drive the design:
 *
 *  1. A refresh or a login must never replay a sound. Hundreds of notifications
 *     can be waiting when the app opens, and ringing for each one would make
 *     the feature unbearable enough that people mute the tab. So the first
 *     response only *records* what already exists; only ids that appear later
 *     are treated as new.
 *
 *  2. Browser policy decides what is possible. Autoplaying audio is blocked
 *     until the user interacts with the page, and a permission prompt shown on
 *     load is a prompt people reflexively deny. So the sound is best-effort and
 *     the permission request happens only when someone clicks the button that
 *     asks for it.
 *
 *  3. Nothing here may break the CRM. Every path that touches audio or the
 *     Notification API is wrapped: if the browser refuses, the bell still works
 *     and notifications stay visible in the dropdown.
 */

const SOUND_KEY = 'crm.notifications.sound';
const DESKTOP_KEY = 'crm.notifications.desktop';

type MuteState = 'on' | 'off';

function readMute(): MuteState {
  try {
    return localStorage.getItem(SOUND_KEY) === 'off' ? 'off' : 'on';
  } catch {
    return 'on';
  }
}

let audioContext: AudioContext | null = null;

/**
 * Plays a short two-note chime using the Web Audio API.
 *
 * Synthesised rather than loaded from a file so there is no asset to 404, no
 * extra request on the critical path, and nothing to block on. The gain curve
 * ramps back to zero so the tone ends cleanly instead of clicking.
 */
function playChime(): void {
  try {
    const Ctx = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctx) return;
    if (!audioContext) audioContext = new Ctx();
    const ctx = audioContext;
    // Browsers start the context suspended until a user gesture; resuming here
    // is a no-op if it is already running and silent if it is not allowed yet.
    if (ctx.state === 'suspended') void ctx.resume();

    const now = ctx.currentTime;
    [880, 1174.66].forEach((frequency, index) => {
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = now + index * 0.13;

      oscillator.type = 'sine';
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.16, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.4);

      oscillator.connect(gain);
      gain.connect(ctx.destination);
      oscillator.start(start);
      oscillator.stop(start + 0.45);
    });
  } catch {
    /* sound is a courtesy, never a requirement */
  }
}

export function useNotificationFeedback(notifications: CrmNotification[]) {
  const [soundEnabled, setSoundEnabled] = useState<MuteState>(readMute);
  const [desktopPermission, setDesktopPermission] = useState<NotificationPermission | 'unsupported'>(
    () => (typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported')
  );
  // Whether the user has desktop alerts switched on. State rather than a bare
  // localStorage read: turning them off has to re-render the button, and a ref
  // would leave the toggle showing the old value.
  const [desktopOn, setDesktopOn] = useState<boolean>(() => {
    try {
      return localStorage.getItem(DESKTOP_KEY) === 'on';
    } catch {
      return false;
    }
  });

  // Ids already accounted for. Seeded from the very first response so the
  // backlog present at load is never treated as new.
  const knownIds = useRef<Set<number>>(new Set());
  const seeded = useRef(false);
  const soundEnabledRef = useRef<MuteState>(soundEnabled);
  const desktopOnRef = useRef<boolean>(desktopOn);

  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
  }, [soundEnabled]);

  useEffect(() => {
    desktopOnRef.current = desktopOn;
  }, [desktopOn]);

  useEffect(() => {
    if (!notifications.length) return;

    const fresh: CrmNotification[] = [];
    for (const notification of notifications) {
      if (knownIds.current.has(notification.id)) continue;
      knownIds.current.add(notification.id);
      if (seeded.current) fresh.push(notification);
    }
    // The first pass only records. Subsequent arrivals are genuinely new.
    seeded.current = true;
    if (!fresh.length) return;

    if (soundEnabledRef.current !== 'off') playChime();

    // Desktop alerts: only when the user has granted permission and turned them
    // on. `tag` collapses repeats so a poll that re-reports the same
    // notification cannot stack a second toast.
    try {
      if (
        desktopOnRef.current === 'on' &&
        typeof window !== 'undefined' &&
        'Notification' in window &&
        Notification.permission === 'granted'
      ) {
        for (const notification of fresh.slice(0, 3)) {
          new Notification(notificationTitle(notification), {
            body: notification.message,
            tag: `crm-notification-${notification.id}`,
            silent: soundEnabledRef.current !== 'off', // we already played our own chime
          });
        }
      }
    } catch {
      /* some platforms reject construction; the in-app list still shows it */
    }
  }, [notifications]);

  const toggleSound = useCallback(() => {
    setSoundEnabled((current) => {
      const next: MuteState = current === 'off' ? 'on' : 'off';
      try {
        localStorage.setItem(SOUND_KEY, next);
      } catch {
        /* ignore */
      }
      // Audible confirmation so toggling back on is not silent.
      if (next === 'on') playChime();
      return next;
    });
  }, []);

  /**
   * Asks for desktop permission. Deliberately only ever called from a click:
   * a prompt raised on page load is one people dismiss without reading, and
   * once denied it cannot be asked for again without a settings change.
   */
  const enableDesktop = useCallback(async (): Promise<boolean> => {
    if (typeof window === 'undefined' || !('Notification' in window)) return false;
    try {
      const permission =
        Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
      setDesktopPermission(permission as NotificationPermission);
      const granted = permission === 'granted';
      try {
        localStorage.setItem(DESKTOP_KEY, granted ? 'on' : 'off');
      } catch {
        /* ignore */
      }
      setDesktopOn(granted);
      return granted;
    } catch {
      return false;
    }
  }, []);

  const disableDesktop = useCallback(() => {
    try {
      localStorage.setItem(DESKTOP_KEY, 'off');
    } catch {
      /* ignore */
    }
    setDesktopOn(false);
  }, []);

  return {
    soundEnabled,
    desktopPermission,
    desktopEnabled: desktopOn && desktopPermission === 'granted',
    toggleSound,
    enableDesktop,
    disableDesktop,
  };
}

/** Heading for a desktop toast, derived from what the notification is about. */
export function notificationTitle(notification: CrmNotification): string {
  switch (notification.type) {
    case 'task':
      return 'Task';
    case 'meeting':
      return 'Meeting';
    case 'complaint':
      return 'Client complaint';
    case 'assignment':
      return 'Assignment changed';
    case 'client':
      return 'Client status';
    case 'lead':
    default:
      return 'New lead';
  }
}
