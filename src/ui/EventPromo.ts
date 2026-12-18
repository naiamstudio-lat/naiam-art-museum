import { onLanguageChange } from '../i18n/language';
import { t } from '../i18n/strings';
import { createFollowLink, PRIMARY_SOCIAL } from './SocialLinks';

/**
 * Temporary in-person event promotion: a white announcement bar above
 * the navbar plus a one-time invitation card after the visitor has
 * settled into the museum. Both carry the Luma checkout button and
 * switch themselves off when the event ends.
 *
 * To promote a future event, update this config (and the `event`
 * strings in the locale dictionaries); nothing else needs to change.
 */
export const EVENT_PROMO = {
  /** Luma event id from the checkout embed. */
  lumaEventId: 'evt-qNqKzj6G3ul9Mvf',
  /** Real link target: works even if the Luma script is blocked. */
  url: 'https://luma.com/event/evt-qNqKzj6G3ul9Mvf',
  /** Bar + popup disappear after this instant (event end, Córdoba). */
  endsAt: '2026-12-27T22:30:00-03:00',
  /** Popup delay after the immersive view is ready. */
  popupDelayMs: 8000,
} as const;

const BAR_STORAGE_KEY = `vanguardiart.eventBar.${EVENT_PROMO.lumaEventId}`;
const POPUP_STORAGE_KEY = `vanguardiart.eventPopup.${EVENT_PROMO.lumaEventId}`;

/** True while the promotion should be visible at `now`. */
export function isEventPromoActive(now: Date = new Date()): boolean {
  return now.getTime() < Date.parse(EVENT_PROMO.endsAt);
}

function storageGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null; // Private mode: dismissal lasts for the session only.
  }
}

function storageSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Private mode: nothing to persist.
  }
}

let lumaScriptRequested = false;

/**
 * Load the Luma checkout script exactly once, after both buttons are
 * in the DOM (the script binds the buttons present when it runs and
 * opens the checkout overlay on click). If it is blocked or fails,
 * the buttons remain plain links to the event page.
 */
function loadLumaCheckout(): void {
  if (lumaScriptRequested || document.getElementById('luma-checkout')) return;
  lumaScriptRequested = true;
  const script = document.createElement('script');
  script.id = 'luma-checkout';
  script.src = 'https://embed.lu.ma/checkout-button.js';
  script.async = true;
  document.head.append(script);
}

/**
 * Luma's own checkout close button is a small translucent circle in the
 * viewport corner, easy to miss on desktop. Add our own large, always
 * visible ✕ anchored to the checkout card's top-right corner whenever
 * the overlay opens (theirs is hidden in CSS to avoid a duplicate).
 * Clicking removes the overlay exactly like Luma's own close handler,
 * so reopening checkout keeps working.
 */
function watchLumaCheckout(): void {
  const enhance = (overlay: HTMLElement) => {
    if (overlay.dataset.vanguardiartClose) return;
    overlay.dataset.vanguardiartClose = '1';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'vanguardiart-luma-close';
    close.textContent = '✕';
    close.setAttribute('aria-label', t().event.closeCheckout);
    const place = () => {
      if (!overlay.isConnected) {
        window.removeEventListener('resize', place);
        return;
      }
      const modal = overlay.querySelector('.luma-checkout--modal');
      const rect = modal?.getBoundingClientRect();
      if (!rect || rect.width === 0) return;
      // Overlap the card corner; keep fully on-screen on small viewports.
      const x = Math.min(rect.right - 26, window.innerWidth - 64);
      const y = Math.max(rect.top - 26, 12);
      close.style.left = `${Math.max(x, 12)}px`;
      close.style.top = `${y}px`;
    };
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      overlay.remove();
    });
    overlay.append(close);
    window.addEventListener('resize', place);
    requestAnimationFrame(place);
    // The modal scales in; re-anchor once its transition settles.
    window.setTimeout(place, 350);
  };
  const scan = () =>
    document
      .querySelectorAll<HTMLElement>('.luma-checkout--overlay')
      .forEach(enhance);
  new MutationObserver(scan).observe(document.body, { childList: true });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    document.querySelector('.luma-checkout--overlay')?.remove();
  });
  scan();
}

function checkoutButton(className: string): HTMLAnchorElement {
  const button = document.createElement('a');
  button.className = `${className} luma-checkout--button`;
  button.href = EVENT_PROMO.url;
  button.target = '_blank';
  button.rel = 'noopener';
  button.dataset.lumaAction = 'checkout';
  button.dataset.lumaEventId = EVENT_PROMO.lumaEventId;
  return button;
}

export interface EventPromo {
  /** Call once the splash is gone and the visitor is inside. */
  museumReady: () => void;
  /** Hide the invitation card (e.g. entering studio mode in preview). */
  dismissPopup: () => void;
}

/**
 * Mount the announcement bar + popup inside the museum container.
 * Returns a no-op handle when the event is already over.
 */
export function createEventPromo(container: HTMLElement): EventPromo {
  if (!isEventPromoActive()) return { museumReady: () => {}, dismissPopup: () => {} };

  // --- Announcement bar above the navbar -------------------------------
  const bar = document.createElement('div');
  bar.className = 'event-bar';
  bar.setAttribute('role', 'region');
  const barText = document.createElement('span');
  barText.className = 'event-bar__text';
  const barTextShort = document.createElement('span');
  barTextShort.className = 'event-bar__text-short';
  const barButton = checkoutButton('event-bar__button');
  const barClose = document.createElement('button');
  barClose.type = 'button';
  barClose.className = 'event-bar__close';
  barClose.textContent = '✕';
  bar.append(barText, barTextShort, barButton, barClose);

  const setBarHeight = () => {
    const height = bar.hidden ? 0 : bar.offsetHeight;
    container.style.setProperty('--event-bar-height', `${height}px`);
  };
  const hideBar = () => {
    bar.hidden = true;
    setBarHeight();
  };
  barClose.addEventListener('click', () => {
    storageSet(BAR_STORAGE_KEY, 'dismissed');
    hideBar();
  });
  if (storageGet(BAR_STORAGE_KEY) === 'dismissed') bar.hidden = true;
  container.append(bar);
  setBarHeight();
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(setBarHeight).observe(bar);
  window.addEventListener('resize', setBarHeight);

  // --- One-time invitation popup ---------------------------------------
  const popup = document.createElement('div');
  popup.className = 'event-popup';
  popup.hidden = true;
  popup.innerHTML = `
    <div class="event-popup__card" role="dialog" aria-modal="false">
      <button type="button" class="event-popup__close" data-event="close">✕</button>
      <p class="event-popup__wordmark">Vanguardiart</p>
      <p class="event-popup__line" aria-hidden="true"></p>
      <h2 class="event-popup__title"></h2>
      <p class="event-popup__artists"></p>
      <p class="event-popup__when"></p>
      <p class="event-popup__where"></p>
      <p class="event-popup__free"></p>
      <div class="event-popup__actions">
        <button type="button" class="event-popup__later" data-event="later"></button>
      </div>
      <p class="event-popup__social"></p>
    </div>`;
  const popupButton = checkoutButton('event-popup__button');
  popup.querySelector('.event-popup__actions')!.prepend(popupButton);
  const followPopup = createFollowLink('event-popup__follow');
  popup.querySelector('.event-popup__social')!.append(followPopup.element);
  container.append(popup);

  let popupSettled = storageGet(POPUP_STORAGE_KEY) !== null;
  const settlePopup = (state: 'dismissed' | 'registered') => {
    popupSettled = true;
    storageSet(POPUP_STORAGE_KEY, state);
    popup.classList.remove('is-visible');
    popup.hidden = true;
  };
  popup.querySelector('[data-event="close"]')!.addEventListener('click', () => settlePopup('dismissed'));
  popup.querySelector('[data-event="later"]')!.addEventListener('click', () => settlePopup('dismissed'));
  popupButton.addEventListener('click', () => settlePopup('registered'));

  // --- Copy in the current language -------------------------------------
  const render = () => {
    const text = t().event;
    bar.setAttribute('aria-label', text.popupLabel);
    barText.textContent = text.barText;
    barTextShort.textContent = text.barTextShort;
    barButton.textContent = text.register;
    barClose.setAttribute('aria-label', text.dismissBar);
    const card = popup.querySelector('.event-popup__card')!;
    card.setAttribute('aria-label', text.popupLabel);
    popup.querySelector('.event-popup__title')!.textContent = text.popupTitle;
    popup.querySelector('.event-popup__artists')!.textContent = text.popupArtists;
    popup.querySelector('.event-popup__when')!.textContent = text.popupWhen;
    popup.querySelector('.event-popup__where')!.textContent = text.popupWhere;
    popup.querySelector('.event-popup__free')!.textContent = text.popupFree;
    popupButton.textContent = text.register;
    popup.querySelector('[data-event="later"]')!.textContent = text.notNow;
    popup.querySelector('[data-event="close"]')!.setAttribute('aria-label', text.closePopup);
    const social = t().social;
    followPopup.label.textContent = social.followOn(PRIMARY_SOCIAL.name, PRIMARY_SOCIAL.handle);
    followPopup.element.setAttribute('aria-label', social.followAria(PRIMARY_SOCIAL.name, PRIMARY_SOCIAL.handle));
    document.querySelector('.vanguardiart-luma-close')?.setAttribute('aria-label', text.closeCheckout);
    setBarHeight();
  };
  render();
  onLanguageChange(render);

  // Watch for Luma's overlay so our close ✕ rides on top of it.
  watchLumaCheckout();
  // Both checkout buttons exist now: safe to load Luma once.
  loadLumaCheckout();

  // --- Expiry: switch everything off when the event ends ----------------
  const expire = () => {
    hideBar();
    popup.hidden = true;
    popupSettled = true;
  };
  const msLeft = Date.parse(EVENT_PROMO.endsAt) - Date.now();
  if (msLeft > 0 && msLeft < 2 ** 31 - 1) window.setTimeout(expire, msLeft);
  const expiryTimer = window.setInterval(() => {
    if (!isEventPromoActive()) {
      expire();
      window.clearInterval(expiryTimer);
    }
  }, 60_000);

  // --- Popup timing ------------------------------------------------------
  // A few seconds after entering, and never over the splash, the mobile
  // onboarding, an open dialog, or while pointer lock is engaged (the
  // visitor cannot click it then); it simply waits for a calm moment.
  const popupBlocked = (): boolean =>
    document.pointerLockElement !== null ||
    container.querySelector('.naiam-loading') !== null ||
    container.querySelector('.mobile-onboarding:not([hidden])') !== null ||
    container.querySelector('.naiam-help:not([hidden])') !== null ||
    container.querySelector('.vg-studio:not([hidden])') !== null;

  const tryShowPopup = () => {
    if (popupSettled || !isEventPromoActive()) return;
    if (popupBlocked()) {
      window.setTimeout(tryShowPopup, 2000);
      return;
    }
    popup.hidden = false;
    // Next frame so the entrance transition runs.
    requestAnimationFrame(() => popup.classList.add('is-visible'));
  };

  return {
    museumReady: () => {
      if (!popupSettled) window.setTimeout(tryShowPopup, EVENT_PROMO.popupDelayMs);
    },
    dismissPopup: () => settlePopup('dismissed'),
  };
}
