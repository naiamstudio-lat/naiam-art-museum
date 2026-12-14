import { onLanguageChange } from '../i18n/language';
import { t } from '../i18n/strings';

const STORAGE_KEY = 'vanguardiart.mobileOnboarding.v1';

/** True on touch-first devices (phones/tablets), false on desktop. */
export function isTouchDevice(): boolean {
  return window.matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window;
}

/**
 * First-visit touch onboarding: a translucent layer over the live 3D
 * scene showing, with animated finger gestures, the two real controls —
 * hold-and-move the bottom-left joystick to walk, drag anywhere else to
 * look around — plus tap-an-artwork. It never blocks the scene
 * (pointer-events: none except the dismiss button), so the visitor can
 * try the gestures right through it; the first successful joystick push
 * dismisses it. Shown once (localStorage), reopened from the ? button.
 * Custom CSS/JS only — no extra dependency for three animated hints.
 */
export class MobileOnboarding {
  private readonly element: HTMLDivElement;
  private dragStart: { pointerId: number; x: number; y: number } | null = null;

  constructor(parent: HTMLElement) {
    this.element = document.createElement('div');
    this.element.className = 'mobile-onboarding';
    this.element.hidden = true;
    this.element.setAttribute('role', 'dialog');
    this.element.setAttribute('aria-modal', 'false');
    parent.append(this.element);
    this.render();
    onLanguageChange(() => this.render());

    // A real look-drag through the overlay also counts as "got it":
    // dismiss after the visitor has dragged a meaningful distance.
    window.addEventListener('pointerdown', this.onPointerDown, { passive: true });
    window.addEventListener('pointermove', this.onPointerMove, { passive: true });
    window.addEventListener('pointerup', this.onPointerUp, { passive: true });
    window.addEventListener('pointercancel', this.onPointerUp, { passive: true });
  }

  /** Show on first touch visit only; safe to call on desktop (no-op). */
  maybeShow(): void {
    if (!isTouchDevice()) return;
    let seen = false;
    try {
      seen = window.localStorage.getItem(STORAGE_KEY) === 'seen';
    } catch {
      seen = false;
    }
    if (!seen) this.show();
  }

  /** Force-show (the ? help button on touch devices). */
  show(): void {
    if (!isTouchDevice()) return;
    this.element.hidden = false;
    // Restart CSS gesture animations each time it opens.
    this.element.classList.remove('is-open');
    void this.element.offsetWidth;
    this.element.classList.add('is-open');
  }

  dismiss = (): void => {
    if (this.element.hidden) return;
    this.element.hidden = true;
    this.element.classList.remove('is-open');
    try {
      window.localStorage.setItem(STORAGE_KEY, 'seen');
    } catch {
      // Private mode: it will simply show again next visit.
    }
  };

  private render(): void {
    const text = t().onboarding;
    this.element.setAttribute('aria-label', text.label);
    this.element.innerHTML = `
      <div class="mobile-onboarding__veil"></div>
      <div class="mobile-onboarding__look" aria-hidden="true">
        <span class="mobile-onboarding__finger mobile-onboarding__finger--look"></span>
        <span class="mobile-onboarding__trail mobile-onboarding__trail--look"></span>
      </div>
      <p class="mobile-onboarding__caption mobile-onboarding__caption--look">${text.look}</p>
      <p class="mobile-onboarding__caption mobile-onboarding__caption--tap">${text.tapArtwork}</p>
      <div class="mobile-onboarding__walk" aria-hidden="true">
        <span class="mobile-onboarding__ring"></span>
        <span class="mobile-onboarding__finger mobile-onboarding__finger--walk"></span>
      </div>
      <p class="mobile-onboarding__caption mobile-onboarding__caption--walk">${text.walk}</p>
      <button type="button" class="mobile-onboarding__dismiss">${text.dismiss}</button>`;
    this.element
      .querySelector('.mobile-onboarding__dismiss')!
      .addEventListener('click', this.dismiss);
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (this.element.hidden || event.pointerType === 'mouse') return;
    // Joystick pushes dismiss via onJoystickFirstMove; here we only
    // watch look-drags that start outside the joystick corner.
    const inJoystickCorner =
      event.clientX < 190 && event.clientY > window.innerHeight - 210;
    if (!inJoystickCorner) {
      this.dragStart = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
    }
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (!this.dragStart || event.pointerId !== this.dragStart.pointerId) return;
    const moved = Math.hypot(event.clientX - this.dragStart.x, event.clientY - this.dragStart.y);
    if (moved > 70) {
      this.dragStart = null;
      this.dismiss();
    }
  };

  private readonly onPointerUp = (): void => {
    this.dragStart = null;
  };
}
