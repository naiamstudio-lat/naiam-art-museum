/** Sotto questa frazione della corsa il joystick è considerato fermo, per evitare derive involontarie. */
import { onLanguageChange } from '../i18n/language';
import { t } from '../i18n/strings';

const DEAD_ZONE = 0.12;

/** Joystick virtuale per muoversi dal touch screen. */
export class Joystick {
  /** Direzione corrente, con componenti tra -1 e 1: x verso destra, y in avanti. */
  readonly value = { x: 0, y: 0 };

  /** Called once the visitor first pushes the joystick far enough to walk. */
  onFirstMove: (() => void) | null = null;

  /** Called on every push far enough to walk (onboarding step checks). */
  onMove: (() => void) | null = null;

  private readonly element: HTMLDivElement;
  private readonly knob: HTMLDivElement;
  private readonly label: HTMLDivElement;
  private hasMoved = false;
  private pointerId: number | null = null;

  constructor(parent: HTMLElement) {
    this.element = document.createElement('div');
    this.element.className = 'joystick';
    this.element.hidden = true;
    this.knob = document.createElement('div');
    this.knob.className = 'joystick__knob';
    // Direction chevrons + a "Walk" label make the affordance obvious
    // before first use; both fade away once the visitor walks.
    for (const direction of ['up', 'down', 'left', 'right'] as const) {
      const chevron = document.createElement('span');
      chevron.className = `joystick__chevron joystick__chevron--${direction}`;
      chevron.setAttribute('aria-hidden', 'true');
      this.element.append(chevron);
    }
    this.label = document.createElement('div');
    this.label.className = 'joystick__label';
    const renderLabel = (): void => {
      this.label.textContent = t().onboarding.walkLabel;
      this.element.setAttribute('aria-label', t().onboarding.walk);
    };
    renderLabel();
    onLanguageChange(renderLabel);
    this.element.append(this.knob, this.label);
    parent.append(this.element);

    this.element.addEventListener('pointerdown', this.onPointerDown);
    this.element.addEventListener('pointermove', this.onPointerMove);
    this.element.addEventListener('pointerup', this.onPointerUp);
    this.element.addEventListener('pointercancel', this.onPointerUp);
  }

  set visible(visible: boolean) {
    this.element.hidden = !visible;
    if (!visible) this.reset();
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (this.pointerId !== null) return;
    this.pointerId = event.pointerId;
    this.element.setPointerCapture(event.pointerId);
    this.track(event);
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (event.pointerId === this.pointerId) this.track(event);
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (event.pointerId === this.pointerId) this.reset();
  };

  private track(event: PointerEvent): void {
    const rect = this.element.getBoundingClientRect();
    const maxDistance = (rect.width - this.knob.offsetWidth) / 2;
    let dx = event.clientX - (rect.left + rect.width / 2);
    let dy = event.clientY - (rect.top + rect.height / 2);
    const distance = Math.hypot(dx, dy);
    if (distance > maxDistance) {
      dx *= maxDistance / distance;
      dy *= maxDistance / distance;
    }
    this.knob.style.transform = `translate(${dx}px, ${dy}px)`;

    // Riporta l'intervallo [DEAD_ZONE, 1] a [0, 1] mantenendo la direzione.
    const magnitude = Math.min(distance / maxDistance, 1);
    const scale = magnitude < DEAD_ZONE ? 0 : (magnitude - DEAD_ZONE) / (1 - DEAD_ZONE) / magnitude;
    this.value.x = (dx / maxDistance) * scale;
    this.value.y = (-dy / maxDistance) * scale;
    if (magnitude > 0.35) {
      this.onMove?.();
      if (!this.hasMoved) {
        this.hasMoved = true;
        this.element.classList.add('is-used');
        this.onFirstMove?.();
      }
    }
  }

  private reset(): void {
    this.pointerId = null;
    this.value.x = 0;
    this.value.y = 0;
    this.knob.style.transform = '';
  }
}
