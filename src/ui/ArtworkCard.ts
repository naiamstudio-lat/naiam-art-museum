import type * as THREE from 'three';
import { artworkOf } from '../artworks/pickArtwork';
import { textsOf, type Artwork } from '../artworks/artworksData';
import type { PlayerControls } from '../controls/PlayerControls';
import { language, locale, onLanguageChange, type Language } from '../i18n/language';
import { formatYear, t } from '../i18n/strings';
import { HEADPHONES_ICON } from './icons';
import { formatPrice, marketplaceOf } from '../marketplace';

export interface ArtworkCardActions {
  startTour(group: THREE.Object3D): void;
  view(group: THREE.Object3D): void;
  close(): void;
}

/**
 * Scheda dell'opera davanti a cui ci si è fermati: autore, titolo, anno, misure, luogo, descrizione e il pulsante
 * dell'audioguida, se c'è; per i quadri senza audioguida, quello per vederli a tutto schermo.
 */
export class ArtworkCard {
  private readonly controls: PlayerControls;
  private readonly root: HTMLElement;
  private readonly hint: HTMLButtonElement;
  private readonly actions: ArtworkCardActions;
  private group: THREE.Object3D | null = null;
  private hintGroup: THREE.Object3D | null = null;
  private touch = false;
  private viewing = false;
  private language: Language = language();

  constructor(parent: HTMLElement, controls: PlayerControls, actions: ArtworkCardActions) {
    this.controls = controls;
    this.actions = actions;
    this.root = document.createElement('section');
    this.root.className = 'card';
    this.root.hidden = true;
    this.root.setAttribute('aria-live', 'polite');
    const setLabel = () => this.root.setAttribute('aria-label', t().card.label);
    setLabel();
    onLanguageChange(setLabel);
    this.root.addEventListener('click', (event) => {
      const target = event.target as HTMLElement;
      const action = target.closest<HTMLElement>('[data-action]')?.dataset.action;
      if (this.group && action === 'tour') this.actions.startTour(this.group);
      if (this.group && action === 'view') this.actions.view(this.group);
      if (action === 'close') this.actions.close();
      if (target.closest('.card__more')) this.toggleDescription();
    });

    // Minimal proximity hint only: title + tap/click prompt in a small
    // bottom chip. The full description/audio-guide card never opens
    // just because the visitor walked close to a painting.
    this.hint = document.createElement('button');
    this.hint.type = 'button';
    this.hint.className = 'artwork-hint';
    this.hint.hidden = true;
    this.hint.addEventListener('click', () => {
      if (this.hintGroup) this.actions.view(this.hintGroup);
    });
    parent.append(this.root, this.hint);
  }

  /** The artwork whose detail card is open, if any. */
  get current(): THREE.Object3D | null {
    return this.root.hidden ? null : this.group;
  }

  /** The nearby artwork named by the small hint chip, if any. */
  get hintCurrent(): THREE.Object3D | null {
    return this.hint.hidden ? null : this.hintGroup;
  }

  /**
   * Called every frame. `detailGroup` is the artwork explicitly opened
   * by tap/click (close-up view); only it gets the description and
   * audio-guide card. `hintGroup` is merely nearby and looked at: it
   * only gets the small bottom chip, never the card.
   */
  update(detailGroup: THREE.Object3D | null, hintGroup: THREE.Object3D | null, visible: boolean, viewing: boolean): void {
    if (!visible) {
      this.hide();
      return;
    }
    const touch = this.controls.isTouchMode;
    const stale = touch !== this.touch || viewing !== this.viewing || language() !== this.language;

    if (detailGroup) {
      if (detailGroup !== this.group || stale) {
        this.group = detailGroup;
        this.root.classList.toggle('card--viewing', viewing);
        this.render(artworkOf(detailGroup));
      }
      this.root.hidden = false;
    } else {
      this.root.hidden = true;
      this.group = null;
    }

    const nextHint = viewing ? null : hintGroup;
    if (nextHint) {
      if (nextHint !== this.hintGroup || stale) {
        this.hintGroup = nextHint;
        const { title } = textsOf(artworkOf(nextHint));
        const prompt = touch ? t().card.tapForDetails : t().card.clickForDetails;
        this.hint.innerHTML = `<span class="artwork-hint__title">${escapeHtml(title)}</span><span class="artwork-hint__prompt">${escapeHtml(prompt)}</span>`;
        this.hint.setAttribute('aria-label', `${title} — ${prompt}`);
      }
      this.hint.hidden = false;
    } else {
      this.hint.hidden = true;
      this.hintGroup = null;
    }

    this.touch = touch;
    this.viewing = viewing;
    this.language = language();
  }

  /** Sugli schermi piccoli la descrizione è ridotta a poche righe: il pulsante la apre e la richiude. */
  private toggleDescription(): void {
    const expanded = this.root.classList.toggle('card--expanded');
    const more = this.root.querySelector('.card__more');
    if (!more) return;
    more.textContent = expanded ? t().card.less : t().card.more;
    more.setAttribute('aria-expanded', String(expanded));
  }

  private hide(): void {
    this.root.hidden = true;
    this.hint.hidden = true;
    this.group = null;
    this.hintGroup = null;
  }

  private render(artwork: Artwork): void {
    const { title, author, location, description, technique } = textsOf(artwork);
    const text = t().card;
    const date = artwork.year === undefined ? '' : formatYear(artwork.year);
    const stops = artwork.tour?.length ?? 0;
    const shortcut = this.touch ? '' : `<kbd>${text.enterKey}</kbd>`;
    let action = '';
    if (stops) {
      action = `
        <button type="button" class="card__audio" data-action="tour">
          <span class="card__audio-icon">${HEADPHONES_ICON}</span>
          <span class="card__audio-text">
            <span class="card__audio-title">${text.startTour}</span>
            <span class="card__audio-note">${text.tourNote(stops)}</span>
          </span>
          ${shortcut}
        </button>`;
    } else if (!this.viewing) {
      action = `<button type="button" class="card__button card__button--view" data-action="view"><span>${text.view}</span>${shortcut}</button>`;
    }

    // Catalogue/placard layout (Ethan's reference): serif title at the
    // top, italic technique, the artwork image centered, then the
    // meaning/description, with date, dimensions, price and the buy
    // link inside the same cream paper card.
    const subtitle = [technique, date].filter(Boolean).join(' · ');
    const facts = [author, formatSize(artwork), location].filter(Boolean).join(' · ');
    const image = artwork.image
      ? `<figure class="card__figure"><img class="card__image" src="${escapeHtml(artwork.image)}" alt="${escapeHtml(title)}" loading="lazy" /></figure>`
      : '';
    const about = description
      ? `<h3 class="card__about">${escapeHtml(text.about)}</h3>
         <p class="card__description">${escapeHtml(description)}</p>`
      : '';

    this.root.classList.remove('card--expanded');
    this.root.innerHTML = `
      <button type="button" class="card__close" data-action="close" aria-label="${escapeHtml(text.close)}" title="${escapeHtml(text.close)}">✕</button>
      <h2 class="card__title">${escapeHtml(title)}</h2>
      ${subtitle ? `<p class="card__technique">${escapeHtml(subtitle)}</p>` : ''}
      ${image}
      ${facts ? `<p class="card__facts">${escapeHtml(facts)}</p>` : ''}
      ${about}
      ${saleBlock(artwork)}
      ${action}
      ${sourceLink(artwork.source)}`;
    this.root.scrollTop = 0;
    // Hide a marketplace favicon that fails to load; the button stays usable.
    this.root.querySelectorAll<HTMLImageElement>('.card__buy-icon').forEach((icon) => {
      icon.addEventListener('error', () => icon.remove(), { once: true });
    });
    const cardImage = this.root.querySelector<HTMLImageElement>('.card__image');
    cardImage?.addEventListener('error', () => cardImage.closest('.card__figure')?.remove(), { once: true });
  }
}

/** Misure come nelle didascalie dei musei: altezza × larghezza, in centimetri. */
function formatSize({ width, height }: Artwork): string {
  const cm = (meters: number) => (meters * 100).toLocaleString(locale(), { maximumFractionDigits: 1 });
  return `${cm(height)} × ${cm(width)} cm`;
}

/** Price, sold stamp and buy button, only when the artist set them in the panel. */
function saleBlock(artwork: Artwork): string {
  const price =
    artwork.priceAmount === undefined
      ? ''
      : `<p class="card__price${artwork.isSold ? ' card__price--sold' : ''}">${escapeHtml(formatPrice(artwork.priceAmount, artwork.priceCurrency ?? 'USD', locale()))}</p>`;
  // Sold stamp beside the price (or alone when no price is set). The buy
  // button is hidden for sold works so visitors cannot click through.
  const sold = artwork.isSold
    ? `<span class="card__sold" role="status">${escapeHtml(t().card.sold)}</span>`
    : '';
  const market = marketplaceOf(artwork.purchaseUrl);
  const buy =
    !artwork.isSold && market && artwork.purchaseUrl
      ? `<a class="card__buy" href="${escapeHtml(artwork.purchaseUrl)}" target="_blank" rel="noopener noreferrer">
           <img class="card__buy-icon" src="${escapeHtml(market.faviconUrl)}" alt="" width="18" height="18" />
           <span>${escapeHtml(t().card.buyOn(market.name))}</span>
         </a>`
      : '';
  if (!price && !buy && !sold) return '';
  return `<div class="card__sale">${price}${sold}${buy}</div>`;
}

function sourceLink(source: string | undefined): string {
  if (!source) return '';
  let host: string;
  try {
    const url = new URL(source);
    // Only https links are rendered clickable (never javascript:/data:).
    if (url.protocol !== 'https:') return '';
    host = url.hostname;
  } catch {
    return '';
  }
  const name = host.endsWith('wikimedia.org') ? 'Wikimedia Commons' : host;
  return `<a class="card__source" href="${escapeHtml(source)}" target="_blank" rel="noopener">${escapeHtml(t().card.image(name))}</a>`;
}

/** I testi arrivano da Sanity: vanno inseriti come testo, non come HTML. */
function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.codePointAt(0)};`);
}
