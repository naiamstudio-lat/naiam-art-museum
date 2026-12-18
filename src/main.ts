import * as THREE from 'three';
import '@fontsource/cormorant-garamond/latin-600.css';
import '@fontsource/dancing-script/latin-600.css';
import '@fontsource/source-sans-3/latin-400.css';
import '@fontsource/source-sans-3/latin-600.css';
import './style.css';
import { loadCatalog, type Artwork } from './artworks/artworksData';
import { prefetchImages } from './artworks/imageCache';
import { artworkOf, pickArtworkPart, type ArtworkPart } from './artworks/pickArtwork';
import { isNearArtwork } from './artworks/proximity';
import { animateTourBadges } from './artworks/tourBadge';
import { PlayerControls } from './controls/PlayerControls';
import { artistRoomBio, type ArtistRoom } from './data/artists';
import { settings } from './data/settings';
import { detectCountryLanguage, language, onLanguageChange } from './i18n/language';
import { createLanguageToggle } from './i18n/LanguageToggle';
import { t } from './i18n/strings';
import { compareByYear, planRooms, roomTitle } from './rooms/plan';
import { RoomManager, type RoomInfo } from './rooms/RoomManager';
import { Museum } from './scene/Museum';
import { createReflectionMap } from './scene/reflections';
import { roomTheme } from './scene/roomTheme';
import { GuidedTour } from './tour/GuidedTour';
import { AimHint, type AimTarget } from './ui/AimHint';
import { ArtworkCard } from './ui/ArtworkCard';
import { createControlsHint } from './ui/ControlsHint';
import { createEventPromo } from './ui/EventPromo';
import { Minimap } from './ui/Minimap';
import { isTouchDevice, MobileOnboarding } from './ui/MobileOnboarding';
import { RoomMap } from './ui/RoomMap';
import { createFollowLink, PRIMARY_SOCIAL } from './ui/SocialLinks';
import { Toast } from './ui/Toast';
import { ArtworkViewer } from './viewer/ArtworkViewer';
import {
  fetchStudioState,
  isStudioPreview,
  type StudioRemote,
  type StudioSession,
} from './studio/previewState';
import { StudioMode } from './studio/StudioMode';

const container = document.querySelector<HTMLElement>('#app');
if (!container) throw new Error('Elemento #app non trovato in index.html');

/**
 * Real signed-in session (GET /api/me), fetched in parallel with scene
 * setup and the catalog. Visitors get a 401 and simply never see studio
 * mode: no button, no chips, no dock. Only an artist account with an
 * assigned room, or the platform account, unlocks it — the host and
 * query parameters never grant access.
 */
interface MuseumSession {
  role: 'admin' | 'artist';
  artistId: string | null;
  email: string;
}

async function loadSession(): Promise<MuseumSession | null> {
  try {
    const response = await fetch(`${import.meta.env.BASE_URL}api/me`, {
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!response.ok) return null;
    const data: unknown = await response.json().catch(() => null);
    if (typeof data !== 'object' || data === null) return null;
    const user = (data as { user?: unknown }).user;
    if (typeof user !== 'object' || user === null) return null;
    const fields = user as Record<string, unknown>;
    if (fields.role !== 'admin' && fields.role !== 'artist') return null;
    return {
      role: fields.role,
      artistId: typeof fields.artistId === 'string' && fields.artistId ? fields.artistId : null,
      email: typeof fields.email === 'string' ? fields.email : '',
    };
  } catch {
    return null;
  }
}

const sessionPromise = loadSession();
let session: MuseumSession | null = null;
let museumIsReady = false;

const museum = new Museum(container);

const maxAnisotropy = museum.renderer.capabilities.getMaxAnisotropy();
const reflections = createReflectionMap(museum.renderer);

// Luce diffusa per tutto il museo: calda dall'alto; dal basso il riflesso chiaro di pavimento e pareti.
const ambientLight = new THREE.HemisphereLight(0xfffaf2, 0xd9d3cb, settings.lights.ambientIntensity);
museum.scene.add(ambientLight);

// In alto a destra: la mappa della sala, che toccata si ingrandisce, e sotto il pulsante che riapre le istruzioni.
const hud = document.createElement('div');
hud.className = 'hud';
container.append(hud);
const minimap = new Minimap(hud, () => openRoomMap());
const toast = new Toast(container);

// Le sale si generano dalle tappe scelte nel menu iniziale; sono costruite solo quelle vicine al visitatore.
const rooms = new RoomManager({
  scene: museum.scene,
  renderer: museum.renderer,
  camera: museum.camera,
  room: settings.rooms,
  layout: { ...settings.rooms, ...settings.artworks },
  barriers: settings.barriers,
  hang: { maxAnisotropy, reflections, spotStrength: settings.artworks.spotStrength },
  lights: { count: settings.visit.perRoom, fadeDuration: settings.lights.fadeDuration },
  onRoomChange: (room, total) => {
    minimap.setRoom(minimapRoom(room, total));
    announceRoom(room, total);
    // Ambient follows the room theme: brighter and neutral in the
    // white museum, warm in the classic and botanical rooms.
    const theme = roomTheme(room.artist.theme?.themeId);
    if (theme) {
      ambientLight.color.set(theme.light.ambient);
      ambientLight.intensity = settings.lights.ambientIntensity * theme.light.ambientIntensity;
    }
  },
});

const controls = new PlayerControls(museum.camera, museum.renderer.domElement, rooms.colliders, settings.player);
museum.onUpdate((delta) => controls.update(delta));

// First-visit touch onboarding, sequential steps: walk joystick ->
// drag right to look -> tap artwork. A joystick push completes only
// step 1; it must not close the whole onboarding (the look step
// would never be seen).
const mobileOnboarding = new MobileOnboarding(container);
controls.onJoystickMove = () => mobileOnboarding.onWalkGesture();

let catalog: Artwork[] = [];
let artistRooms: ArtistRoom[] = [];

// Direct entry: visitors land straight inside the museum. No start screen,
// no route builder, no "click to enter" funnel. A slim Naiam header stays
// on top; pointer lock starts on the first click inside the scene (browser
// rule) and narration only after a user interaction (autoplay rule).
const header = document.createElement('header');
header.className = 'naiam-header';
header.innerHTML = `
  <a class="naiam-header__brand" href="https://naiamstudio.com" target="_blank" rel="noopener">
    <img src="${import.meta.env.BASE_URL}naiam-logo.png" alt="Naiam Studio" />
    <span>Vanguardiart</span>
  </a>
  <p class="naiam-header__room" aria-live="polite"></p>
  <nav class="naiam-header__actions">
    <button type="button" class="naiam-header__button" data-action="artists"></button>
    <a class="naiam-header__button" data-action="panel" href="${import.meta.env.BASE_URL}panel?next=/"></a>
    <button type="button" class="naiam-header__button" data-action="help">?</button>
  </nav>`;
// "Follow us" pill first in the actions row; icon-only on phones so
// the navbar never overflows next to Artists / Sign in / ES-EN.
const followNav = createFollowLink('naiam-header__button naiam-header__follow');
const headerActions = header.querySelector('.naiam-header__actions')!;
headerActions.prepend(followNav.element);
headerActions.append(createLanguageToggle());
container.append(header);

// Temporary event promotion: white announcement bar above the navbar
// plus a one-time invitation card; both auto-expire after the event.
const eventPromo = createEventPromo(container);

// nft.vanguardiart.com only: discreet testnet banner + noindex. The
// banner is presentation; studio access comes from the real session.
if (isStudioPreview()) {
  const banner = document.createElement('div');
  banner.className = 'vg-preview-banner';
  banner.textContent = 'Preview · testnet';
  container.append(banner);
  const robots = document.createElement('meta');
  robots.name = 'robots';
  robots.content = 'noindex,nofollow,noarchive';
  document.head.append(robots);
}

// Desktop immersive hint: while pointer lock is engaged, a floating
// pill stays visible the whole session so the visitor always knows Esc
// exits (it only dims after a few seconds, never disappears). Never
// blocks clicks and never shows on touch devices.
const escHint = document.createElement('div');
escHint.className = 'esc-hint';
escHint.setAttribute('aria-hidden', 'true');
container.append(escHint);
let escHintTimer: number | undefined;
document.addEventListener('pointerlockchange', () => {
  window.clearTimeout(escHintTimer);
  const locked = document.pointerLockElement !== null;
  const finePointer = window.matchMedia('(pointer: fine)').matches;
  escHint.classList.toggle('is-visible', locked && finePointer);
  escHint.classList.remove('is-dimmed');
  if (locked && finePointer) {
    escHintTimer = window.setTimeout(() => escHint.classList.add('is-dimmed'), 6000);
  }
});
const headerRoom = header.querySelector<HTMLElement>('.naiam-header__room')!;

// Explicit hidden-room preview (?preview=<roomId> from the panel) is
// always badged, so it can never be mistaken for the public museum.
const previewBadge = document.createElement('div');
previewBadge.className = 'preview-badge';
previewBadge.hidden = true;
container.append(previewBadge);
let previewState: { roomId: string; isPublished: boolean } | undefined;

// Direct room link (/room/<slug>): the slug the visitor asked for, from
// the server-injected meta marker (functions/room) or the path itself.
// Resolved against the published catalog once it loads: a published room
// spawns the visitor inside it; a hidden/unknown slug never exposes that
// room — the visitor lands in the museum with a clear notice instead.
const requestedRoomSlug =
  document.querySelector<HTMLMetaElement>('meta[name="vanguardiart-room"]')?.content?.trim() ||
  location.pathname.match(/^\/room\/([^/]+)\/?$/)?.[1] ||
  undefined;
let roomUnavailable = false;
let roomDocumentTitle: string | undefined;
const roomNotice = document.createElement('div');
roomNotice.className = 'room-notice';
roomNotice.hidden = true;
roomNotice.setAttribute('role', 'status');
roomNotice.innerHTML = '<p></p><button type="button"></button>';
container.append(roomNotice);
roomNotice.querySelector('button')!.addEventListener('click', () => {
  roomUnavailable = false;
  renderChrome();
});

const loading = document.createElement('div');
loading.className = 'naiam-loading';
loading.setAttribute('role', 'status');
loading.innerHTML = `
  <div class="naiam-loading__brand">
    <span class="naiam-loading__wordmark">Vanguardiart</span>
    <span class="naiam-loading__by">by <img src="${import.meta.env.BASE_URL}naiam-logo-transparent.png" alt="Naiam Studio" /></span>
  </div>
  <div class="naiam-loading__bar" aria-hidden="true"><span></span></div>
  <p></p>`;
container.append(loading);

const help = document.createElement('div');
help.className = 'naiam-help';
help.hidden = true;
help.innerHTML = `
  <div class="naiam-help__card" role="dialog" aria-modal="true">
    <h2></h2>
    <ul>
      <li data-help="move"></li>
      <li data-help="look"></li>
      <li data-help="rooms"></li>
      <li data-help="artworks"></li>
      <li data-help="map"></li>
    </ul>
    <p class="naiam-help__social"></p>
    <p class="naiam-help__credit"></p>
    <button type="button" class="naiam-header__button" data-action="close-help"></button>
  </div>`;
container.append(help);
const followHelp = createFollowLink('naiam-help__follow');
help.querySelector('.naiam-help__social')!.append(followHelp.element);
const setHelp = (open: boolean) => {
  help.hidden = !open;
  controls.enabled = !open;
};
header.querySelector('[data-action="help"]')!.addEventListener('click', () => {
  // On touch, ? reopens the gesture onboarding; on desktop, the help card.
  if (isTouchDevice()) mobileOnboarding.show();
  else setHelp(true);
});
help.querySelector('[data-action="close-help"]')!.addEventListener('click', () => setHelp(false));
help.addEventListener('click', (event) => { if (event.target === help) setHelp(false); });

// Artist directory: jump straight to an artist's room.
const directory = document.createElement('div');
directory.className = 'naiam-help';
directory.hidden = true;
directory.innerHTML = `
  <div class="naiam-help__card" role="dialog" aria-modal="true">
    <h2></h2>
    <p data-directory-lead></p>
    <ul class="naiam-artists"></ul>
    <button type="button" class="naiam-header__button" data-action="close-directory"></button>
  </div>`;
container.append(directory);
const setDirectory = (open: boolean) => {
  directory.hidden = !open;
  controls.enabled = !open;
};
header.querySelector('[data-action="artists"]')!.addEventListener('click', () => setDirectory(true));
directory.querySelector('[data-action="close-directory"]')!.addEventListener('click', () => setDirectory(false));
directory.addEventListener('click', (event) => { if (event.target === directory) setDirectory(false); });

createControlsHint(container, controls);

/** Discreet base-project credit, museum help only (never in the panel). */
const HELP_CREDIT = {
  en: 'Vanguardiart, 3D technology by <a href="https://naiamstudio.com" target="_blank" rel="noopener">Naiam Studio</a> · naiamstudio.com<br />Built on <a href="https://github.com/zDarius21/OpenMuseum" target="_blank" rel="noopener">OpenMuseum by zDarius21</a> (MIT). Demo rooms use public-domain artworks; sources are linked on each artwork card.',
  es: 'Vanguardiart, tecnología 3D de <a href="https://naiamstudio.com" target="_blank" rel="noopener">Naiam Studio</a> · naiamstudio.com<br />Construido sobre <a href="https://github.com/zDarius21/OpenMuseum" target="_blank" rel="noopener">OpenMuseum de zDarius21</a> (MIT). Las salas demo usan obras de dominio público; las fuentes están enlazadas en cada ficha.',
};

/** Navbar, help and directory chrome in the current language (ES/EN). */
function renderChrome(): void {
  const text = t();
  document.title = roomDocumentTitle ?? text.page.title;
  roomNotice.hidden = !roomUnavailable;
  if (roomUnavailable) {
    roomNotice.querySelector('p')!.textContent = text.nav.roomUnavailable;
    const close = roomNotice.querySelector('button')!;
    close.textContent = '×';
    close.setAttribute('aria-label', text.nav.roomUnavailableClose);
  }
  header.querySelector('[data-action="artists"]')!.textContent = text.nav.artists;
  header.querySelector('[data-action="panel"]')!.textContent = text.nav.access;
  const studioButton = header.querySelector('[data-action="studio"]');
  if (studioButton) studioButton.textContent = language() === 'es' ? 'Modo estudio' : 'Studio mode';
  header.querySelector('[data-action="help"]')!.setAttribute('aria-label', text.nav.help);
  followNav.label.textContent = text.social.follow;
  followNav.element.setAttribute('aria-label', text.social.followAria(PRIMARY_SOCIAL.name, PRIMARY_SOCIAL.handle));
  followNav.element.title = text.social.followOn(PRIMARY_SOCIAL.name, PRIMARY_SOCIAL.handle);
  followHelp.label.textContent = text.social.followOn(PRIMARY_SOCIAL.name, PRIMARY_SOCIAL.handle);
  followHelp.element.setAttribute('aria-label', text.social.followAria(PRIMARY_SOCIAL.name, PRIMARY_SOCIAL.handle));
  escHint.innerHTML = `${text.hint.escBefore} <kbd>Esc</kbd> ${text.hint.escAfter}`;
  previewBadge.hidden = !previewState;
  if (previewState) {
    previewBadge.textContent = previewState.isPublished ? text.nav.previewRoom : text.nav.previewHidden;
  }
  const loadingText = loading.querySelector('p');
  if (loadingText) loadingText.textContent = text.nav.entering;
  const helpCard = help.querySelector('.naiam-help__card')!;
  helpCard.setAttribute('aria-label', text.help.title);
  helpCard.querySelector('h2')!.textContent = text.help.title;
  for (const key of ['move', 'look', 'rooms', 'artworks', 'map'] as const) {
    helpCard.querySelector(`[data-help="${key}"]`)!.innerHTML = text.help[key];
  }
  helpCard.querySelector('.naiam-help__credit')!.innerHTML = HELP_CREDIT[language()];
  help.querySelector('[data-action="close-help"]')!.textContent = text.help.back;
  const directoryCard = directory.querySelector('.naiam-help__card')!;
  directoryCard.setAttribute('aria-label', text.directory.title);
  directoryCard.querySelector('h2')!.textContent = text.directory.title;
  directoryCard.querySelector('[data-directory-lead]')!.textContent = text.directory.lead;
  directory.querySelector('[data-action="close-directory"]')!.textContent = text.directory.back;
  const room = rooms.current;
  if (room) headerRoom.textContent = text.room.caption(room.index + 1, rooms.rooms.length, roomTitle(room));
}
renderChrome();
void detectCountryLanguage();

/** Build every artist room and place the visitor at the entrance of the
 *  requested room (direct link) or of the first published one. */
async function createMuseum(): Promise<void> {
  const plans = planRooms(catalog, artistRooms, settings.visit.perRoom);
  rooms.plan(plans);
  const requestedIndex = requestedRoomSlug
    ? plans.findIndex((plan) => plan.artist.slug === requestedRoomSlug)
    : -1;
  if (requestedRoomSlug && requestedIndex < 0) roomUnavailable = true;
  // A signed-in artist lands in their own room when it is published
  // (it is in the real catalog); a direct room link still wins.
  const ownArtistId = session?.role === 'artist' ? session.artistId : null;
  const ownRoomIndex = ownArtistId
    ? plans.findIndex((plan) => plan.artist.id === ownArtistId)
    : -1;
  const startIndex = requestedIndex >= 0 ? requestedIndex : ownRoomIndex >= 0 ? ownRoomIndex : 0;
  if (requestedIndex >= 0) {
    const artist = plans[requestedIndex].artist;
    const exhibition = artist.exhibitionTitle?.trim();
    const name = artist.name[language()];
    roomDocumentTitle = exhibition ? `${exhibition} — ${name} · Vanguardiart` : `${name} · Vanguardiart`;
  }
  renderChrome();
  const { position, lookAt } = rooms.startOf(startIndex);
  museum.camera.position.set(position.x, settings.camera.eyeHeight, position.z);
  museum.camera.lookAt(lookAt.x, settings.camera.eyeHeight, lookAt.z);
  prefetchImages(plans.flatMap((plan) => plan.artworks.flatMap((artwork) => artwork.image ?? [])));

  // Artist directory entries jump to the room entrance.
  const list = directory.querySelector<HTMLElement>('.naiam-artists')!;
  list.replaceChildren(...plans.map((plan, index) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'naiam-artists__item';
    const name = document.createElement('strong');
    name.textContent = roomTitle(plan);
    const bio = document.createElement('span');
    bio.textContent = artistRoomBio(plan.artist);
    const text = document.createElement('span');
    text.className = 'naiam-artists__text';
    text.append(name, bio);
    // Artist photo thumbnail only when the artist uploaded one;
    // otherwise the entry is plain text, no empty avatar.
    if (plan.artist.photo) {
      const photo = document.createElement('img');
      photo.className = 'naiam-artists__photo';
      photo.src = plan.artist.photo;
      photo.alt = '';
      photo.loading = 'lazy';
      button.append(photo, text);
    } else {
      button.append(text);
    }
    button.addEventListener('click', () => {
      const start = rooms.startOf(index);
      museum.camera.position.set(start.position.x, settings.camera.eyeHeight, start.position.z);
      museum.camera.lookAt(start.lookAt.x, settings.camera.eyeHeight, start.lookAt.z);
      setDirectory(false);
    });
    item.append(button);
    return item;
  }));

  await rooms.enter(() => {}, startIndex);
  loading.remove();
  museumIsReady = true;
  mobileOnboarding.maybeShow();
  eventPromo.museumReady();
  studio?.museumReady();
  const room = rooms.current;
  if (room) announceRoom(room, rooms.rooms.length);
}

/** Il cartello che compare entrando in una sala. */
function announceRoom(room: RoomInfo, total: number): void {
  const caption = t().room.caption(room.index + 1, total, roomTitle(room));
  headerRoom.textContent = caption;
  toast.show(caption, 3000);
}

function minimapRoom(room: RoomInfo, total: number) {
  return {
    bounds: room.bounds,
    barrierDistance: settings.barriers.distance,
    doorWidth: settings.rooms.door.width,
    doors: [room.doors.previous, room.doors.next].filter((wall) => wall !== undefined),
    artWalls: room.layout.artWalls,
    walls: rooms.roomOf(room.index)!.walls,
    // Sulla mappa grande le opere sono numerate in ordine di data, che è l'ordine in cui si incontrano camminando.
    artworks: [...room.layout.placed].sort((a, b) => compareByYear(a.artwork, b.artwork)),
    caption: t().room.caption(room.index + 1, total, roomTitle(room)),
  };
}

// Cambiando lingua dalla schermata iniziale si rifanno i testi già nel museo: cartelli, targhette e la mappa.
// La schermata e la scheda dell'opera si aggiornano da sole.
onLanguageChange(() => {
  renderChrome();
  rooms.refreshTexts();
  const room = rooms.current;
  if (room) minimap.setRoom(minimapRoom(room, rooms.rooms.length));
});

// Scheda, visita guidata e vista ravvicinata si aprono solo stando vicino al cordone davanti al quadro.
const reach = settings.barriers.distance + settings.barriers.maxDistanceFromRope;
const isNear = (group: THREE.Object3D) => isNearArtwork(group, museum.camera.position, reach);

/** Avvia l'audioguida. Dalla vista a tutto schermo parte da dove si è, e alla fine riporta il visitatore al cordone. */
const startTour = (group: THREE.Object3D) => {
  const from = viewer.group === group ? viewer.handOff() : null;
  if (from) tour.start(group, from);
  else tour.requestStart(group);
};
const card = new ArtworkCard(container, controls, {
  startTour,
  view: (group) => viewer.requestStart(group),
  close: () => viewer.exit(),
});
const tour = new GuidedTour({ museum, controls, toast, parent: container, reach, options: settings.tour });
const viewer = new ArtworkViewer({ museum, controls, toast, parent: container, reach, options: settings.viewer });
// La mappa grande della sala va sopra tutto il resto dell'interfaccia.
const roomMap = new RoomMap(container, controls);

// Studio mode: editing layer over the real room, only for a real
// signed-in session. The state is loaded from the API before the mode
// (and its header button) exists at all; visitors and unauthorized
// accounts never see the button, chips or dock. "Acceso" is always a
// real link to the panel (with ?next=/ to return here after sign-in).
let studio: StudioMode | null = null;

async function initStudio(current: MuseumSession | null): Promise<void> {
  if (!current) return;
  const studioSession: StudioSession | null =
    current.role === 'admin'
      ? { role: 'platform', artistId: current.artistId, email: current.email }
      : current.artistId
        ? { role: 'artist', artistId: current.artistId, email: current.email }
        : null;
  if (!studioSession) return;
  let remote: StudioRemote;
  try {
    remote = await fetchStudioState();
  } catch (error) {
    console.error('Studio mode unavailable:', error);
    return;
  }
  // The API role must match the session role; on mismatch, stay a visitor.
  if (remote.role !== studioSession.role) {
    console.error('Studio mode unavailable: role mismatch');
    return;
  }
  studio = new StudioMode({
    container: container! ,
    scene: museum.scene,
    camera: museum.camera,
    controls,
    rooms,
    session: studioSession,
    initialState: remote.state,
    onActivate: () => {
      eventPromo.dismissPopup();
      if (viewer.isActive) viewer.exit();
      help.hidden = true;
      directory.hidden = true;
    },
  });
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'naiam-header__button';
  button.dataset.action = 'studio';
  button.addEventListener('click', () => studio?.activate());
  const panelLink = header.querySelector('[data-action="panel"]')!;
  panelLink.before(button);
  renderChrome();
  // The session/state may resolve after the museum already loaded.
  if (museumIsReady) studio.museumReady();
}

void sessionPromise.then((current) => {
  session = current;
  return initStudio(current);
});
// Explicit tap/click only: the headphones badge starts the audio guide;
// tapping the painting itself opens the close-up detail (description +
// listen button), with no narration until the visitor taps listen.
controls.onTap = (pointer) => {
  if (studio?.active) {
    if (studio.handleSceneTap(pointer)) return true;
    const studioHit = pickArtworkPart(pointer, museum.camera, rooms.artworksRoot);
    // Own-room artwork: studio popup. Anything else (an artist in
    // someone else's room) falls through to the visitor detail below:
    // no editing surfaces there.
    if (studioHit && studio.openArtwork(artworkOf(studioHit.group).id)) return true;
  }
  const hit = pickArtworkPart(pointer, museum.camera, rooms.artworksRoot);
  if (!hit) return false;
  return hit.part === 'badge' ? tour.requestStart(hit.group) : viewer.requestStart(hit.group);
};

/** Explicit open (Enter key / hint chip): close-up detail, never auto-narration. */
const openArtwork = (group: THREE.Object3D) => viewer.requestStart(group);

// A ogni frame: sale da costruire o smontare, scheda (del quadro guardato al centro dello schermo, o di quello
// nella vista ravvicinata), mappa, mirino e bollini delle visite guidate.
const aimHint = new AimHint(container);
const SCREEN_CENTER = new THREE.Vector2(0, 0);
let elapsed = 0;
museum.onUpdate((delta) => {
  rooms.update(museum.camera.position, delta);
  viewer.update(delta);
  const exploring = controls.enabled && !tour.isActive && !studio?.active;
  const hit = exploring ? pickArtworkPart(SCREEN_CENTER, museum.camera, rooms.artworksRoot) : null;
  const looked = hit?.group ?? null;
  const near = looked !== null && isNear(looked);
  // Proximity/looking only earns the small hint chip. The description +
  // audio-guide card opens solely in the explicitly tapped close-up.
  const hinted = exploring && near ? looked : null;
  const focused = viewer.group ?? hinted;
  card.update(viewer.group, hinted, exploring || (viewer.isActive && viewer.infoVisible), viewer.isActive);
  minimap.update(museum.camera, focused && artworkOf(focused).id, exploring);
  roomMap.update(museum.camera);
  aimHint.update(controls.isLocked && exploring, aimTarget(hit, near));
  elapsed += delta;
  animateTourBadges(elapsed);
  studio?.update();
});

/** L'invito sotto il mirino: il pulsante dell'audioguida la avvia, il quadro si apre a tutto schermo; da lontano, avvicinarsi. */
function aimTarget(hit: { group: THREE.Object3D; part: ArtworkPart } | null, near: boolean): AimTarget {
  if (!hit) return 'none';
  if (hit.part === 'badge') return near ? 'tour-near' : 'tour-far';
  if (near) return 'view-near';
  return artworkOf(hit.group).tour?.length ? 'tour-far' : 'none';
}

/** Apre la mappa grande della sala in cui si trova il visitatore, se sta esplorando. Restituisce true se l'ha aperta. */
function openRoomMap(): boolean {
  const room = rooms.current;
  if (!room || !controls.enabled || tour.isActive || viewer.isActive || roomMap.isOpen) return false;
  roomMap.open(minimapRoom(room, rooms.rooms.length));
  return true;
}

// Su PC il tasto M apre la mappa grande; a chiuderla ci pensa la mappa stessa, con M o con Esc.
document.addEventListener('keydown', (event) => {
  if (event.code !== 'KeyM' || event.repeat || event.defaultPrevented || event.target instanceof HTMLInputElement) return;
  if (openRoomMap()) event.preventDefault();
});

// Desktop Enter opens the hinted painting's detail; inside the close-up,
// Enter starts its audio guide (explicit listen action).
document.addEventListener('keydown', (event) => {
  if (event.code !== 'Enter' || event.repeat || event.target instanceof HTMLButtonElement || tour.isActive) return;
  const viewing = viewer.group;
  if (viewing) {
    if (!artworkOf(viewing).tour?.length) return;
    startTour(viewing);
  } else {
    if (!controls.enabled || !card.hintCurrent) return;
    openArtwork(card.hintCurrent);
  }
  event.preventDefault();
});

museum.start();

// Live catalog from the Cloudflare API: published rooms only (whoever is
// signed in), or one explicit preview room. No seed fallback — an empty
// published set shows an honest empty state instead of hidden rooms.
loadCatalog()
  .then(async ({ artists, artworks, preview }) => {
    artistRooms = artists;
    catalog = artworks;
    previewState = preview;
    renderChrome();
    // Session was fetched in parallel; wait for it only to choose the
    // spawn room (a signed-in artist starts in their own room).
    session = await sessionPromise;
    if (artists.length === 0 || artworks.length === 0) {
      if (requestedRoomSlug) {
        roomUnavailable = true;
        renderChrome();
      }
      loading.innerHTML = `<p>${t().nav.emptyMuseum}</p>`;
      return undefined;
    }
    return createMuseum();
  })
  .catch((error: unknown) => {
    console.error('Could not load the artworks:', error);
    loading.innerHTML = `<p>${t().nav.loadError}</p>`;
  });

// In sviluppo `museum`, `controls`, `rooms`, `tour`, `viewer`, `roomMap` e `startScreen` sono raggiungibili dalla console del browser, per il debug.
if (import.meta.env.DEV) Object.assign(window, { museum, controls, rooms, tour, viewer, roomMap, studio });
