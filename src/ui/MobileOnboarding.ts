import { onLanguageChange } from '../i18n/language';
import { t } from '../i18n/strings';

// v2: sequential steps (walk -> look -> tap). Bumping the key makes
// visitors who saw the old all-at-once overlay (which dismissed on the
// first joystick push, hiding the look step) see the corrected
// sequence once.
const STORAGE_KEY = 'vanguardiart.mobileOnboarding.v2';
const TOTAL_STEPS = 3;

/** True on touch-first devices (phones/tablets), false on desktop. */
export function isTouchDevice(): boolean {
  return window.matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window;
}

/**
 * First-visit touch onboarding, one gesture per step so nothing is
 * missed: 1) hold-and-move the bottom-left joystick to walk,
 * 2) drag on the right side to change orientation / look around,
 * 3) tap an artwork for its catalogue card. Completing the gesture
 * being taught (or tapping Next) advances to the next step — it never
 * closes the whole onboarding early. Skip closes all; "Got it" only
 * appears on the final step. The layer is translucent over the live
 * scene and pointer-events: none except its buttons, so each gesture
 * can be tried right through it. Shown once (localStorage), reopened
 * from the ? button. Custom CSS/JS only — no extra dependency.
 */
export class MobileOnboarding {
  private readonly element: HTMLDivElement;
  private step = 0;
  private dragStart: { pointerId: number; x: number; y: number; at: number } | null = null;

  constructor(parent: HTMLElement) {
    this.element = document.createElement('div');
    this.element.className = 'mobile-onboarding';
    this.element.hidden = true;
    this.element.setAttribute('role', 'dialog');
    this.element.setAttribute('aria-modal', 'false');
    parent.append(this.element);
    this.render();
    onLanguageChange(() => this.render());

    // Look-drag / tap detection through the overlay. Joystick pushes
    // arrive via onWalkGesture(); here we watch the rest of the screen.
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

  /** Force-show from step 1 (the ? help button on touch devices). */
  show(): void {
    if (!isTouchDevice()) return;
    this.step = 0;
    this.element.hidden = false;
    this.render();
    // Restart CSS gesture animations each time it opens.
    this.element.classList.remove('is-open');
    void this.element.offsetWidth;
    this.element.classList.add('is-open');
  }

  /** Joystick pushed far enough to walk: completes step 1 only. */
  onWalkGesture = (): void => {
    if (this.element.hidden || this.step !== 0) return;
    this.advance();
  };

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

  private advance(): void {
    if (this.step >= TOTAL_STEPS - 1) {
      this.dismiss();
      return;
    }
    this.step += 1;
    this.dragStart = null;
    this.render();
    // Restart the gesture animation for the new step.
    this.element.classList.remove('is-open');
    void this.element.offsetWidth;
    this.element.classList.add('is-open');
  }

  private render(): void {
    const text = t().onboarding;
    this.element.setAttribute('aria-label', text.label);
    this.element.dataset.step = String(this.step + 1);
    const dots = Array.from({ length: TOTAL_STEPS }, (_, index) =>
      `<span class="mobile-onboarding__dot${index === this.step ? ' is-active' : ''}"></span>`,
    ).join('');
    const stepHtml =
      this.step === 0
        ? `<div class="mobile-onboarding__walk" aria-hidden="true">
             <span class="mobile-onboarding__ring"></span>
             <span class="mobile-onboarding__finger mobile-onboarding__finger--walk"></span>
           </div>
           <p class="mobile-onboarding__caption mobile-onboarding__caption--walk">${text.walk}</p>`
        : this.step === 1
          ? `<div class="mobile-onboarding__look" aria-hidden="true">
               <span class="mobile-onboarding__trail mobile-onboarding__trail--look"></span>
               <span class="mobile-onboarding__finger mobile-onboarding__finger--look"></span>
             </div>
             <p class="mobile-onboarding__caption mobile-onboarding__caption--look">${text.look}</p>`
          : `<div class="mobile-onboarding__tap" aria-hidden="true">
               <span class="mobile-onboarding__ring mobile-onboarding__ring--tap"></span>
               <span class="mobile-onboarding__finger mobile-onboarding__finger--tap"></span>
             </div>
             <p class="mobile-onboarding__caption mobile-onboarding__caption--tap">${text.tapArtwork}</p>`;
    this.element.innerHTML = `
      <div class="mobile-onboarding__veil"></div>
      ${stepHtml}
      <div class="mobile-onboarding__footer">
        <span class="mobile-onboarding__progress" role="img" aria-label="${text.stepOf(this.step + 1, TOTAL_STEPS)}">${dots}</span>
        <span class="mobile-onboarding__step-label">${text.stepOf(this.step + 1, TOTAL_STEPS)}</span>
        <button type="button" class="mobile-onboarding__skip">${text.skip}</button>
        <button type="button" class="mobile-onboarding__next">${
          this.step >= TOTAL_STEPS - 1 ? text.dismiss : text.next
        }</button>
      </div>`;
    this.element.querySelector('.mobile-onboarding__skip')!.addEventListener('click', this.dismiss);
    this.element
      .querySelector('.mobile-onboarding__next')!
      .addEventListener('click', () => this.advance());
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (this.element.hidden || event.pointerType === 'mouse' || this.step === 0) return;
    if ((event.target as HTMLElement | null)?.closest?.('.mobile-onboarding__footer')) return;
    const inJoystickCorner =
      event.clientX < 190 && event.clientY > window.innerHeight - 210;
    if (!inJoystickCorner) {
      this.dragStart = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        at: performance.now(),
      };
    }
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (!this.dragStart || event.pointerId !== this.dragStart.pointerId) return;
    // Step 2 completes on a real look-drag (orientation actually moves).
    if (this.step !== 1) return;
    const moved = Math.hypot(event.clientX - this.dragStart.x, event.clientY - this.dragStart.y);
    if (moved > 60) {
      this.dragStart = null;
      this.advance();
    }
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (!this.dragStart || event.pointerId !== this.dragStart.pointerId) return;
    const start = this.dragStart;
    this.dragStart = null;
    // Step 3 completes on a tap (short, near-stationary touch).
    if (this.step !== 2) return;
    const moved = Math.hypot(event.clientX - start.x, event.clientY - start.y);
    if (moved < 24 && performance.now() - start.at < 500) this.advance();
  };
}
