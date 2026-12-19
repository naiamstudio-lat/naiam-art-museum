import * as THREE from 'three';
import { artworkOf } from '../artworks/pickArtwork';
import type { PlayerControls } from '../controls/PlayerControls';
import { language, onLanguageChange } from '../i18n/language';
import type { RoomManager } from '../rooms/RoomManager';
import type { WallId } from '../scene/Room';
import {
  CEILING_MATERIALS,
  DEFAULT_ROOM_THEME,
  FLOOR_MATERIALS,
  FRAME_MATERIALS,
  ROOM_THEMES,
  WALL_MATERIALS,
  ceilingMaterial,
  floorMaterial,
  frameMaterial,
  themeProblem,
  wallMaterial,
  type RoomThemeSelection,
} from '../scene/roomTheme';
import {
  fetchStudioState,
  logoutStudioSession,
  recordNftAcceptance,
  saveRoomThemeRemote,
  saveStudioStateRemote,
  StudioApiError,
  studioImageUrl,
  STUDIO_REOPEN_KEY,
  type NftIntent,
  type StudioArtwork,
  type StudioRequest,
  type StudioRole,
  type StudioSession,
  type StudioState,
} from './previewState';
import './studio.css';

type Role = StudioRole;
type View = 'room' | 'works' | 'requests';

interface StudioModeOptions {
  container: HTMLElement;
  scene: THREE.Scene;
  camera: THREE.Camera;
  controls: PlayerControls;
  rooms: RoomManager;
  /** Real signed-in session; the role is fixed for the whole visit. */
  session: StudioSession;
  /** Authoritative state already loaded from GET /api/studio. */
  initialState: StudioState;
  onActivate?: () => void;
}

interface NftContext {
  artwork: StudioArtwork;
  contractText: string;
  contractHash: string;
  minted: { real: boolean; tx?: string | null; chain: string } | null;
  listing: { price: number } | null;
}

const CHAINS = {
  baseSepolia: { id: 84532, hex: '0x14a34', name: 'Base Sepolia', rpc: 'https://sepolia.base.org', explorer: 'https://sepolia.basescan.org', sym: 'ETH' },
  avalancheFuji: { id: 43113, hex: '0xa869', name: 'Avalanche Fuji C-Chain', rpc: 'https://api.avax-test.network/ext/bc/C/rpc', explorer: 'https://testnet.snowtrace.io', sym: 'AVAX' },
} as const;
type ChainKey = keyof typeof CHAINS;
const FACTORY = '0xc0a619F595D0F7b45AE66e208Af18DAE6790Ea1B';
const PLATFORM_RECIPIENT = '0xe3a21623c5ADC02D184996a7E0ee17d1d0799645';

const COPY = {
  es: {
    artist: 'Vista artista', platform: 'Vista plataforma', room: 'Sala', works: 'Obras', requests: 'Solicitudes',
    share: 'Compartir', exit: 'Salir', logout: 'Cerrar sesión', published: 'Publicada', changeReview: 'Cambio en revisión', inReview: 'En revisión',
    draft: 'Borrador', rejected: 'Rechazada', empty: 'Marco libre · agregar obra', esc: 'Esc cierra el popup · Salir vuelve a visitante',
    welcome: 'Modo estudio dentro de tu sala. Tocá una obra o el marco libre para empezar.',
    platformWelcome: 'Vista plataforma: aprobá solicitudes con la obra en contexto de sala.',
    artistWelcome: 'Vista artista: tu sala en modo estudio.',
  },
  en: {
    artist: 'Artist view', platform: 'Platform view', room: 'Room', works: 'Artworks', requests: 'Requests',
    share: 'Share', exit: 'Exit', logout: 'Log out', published: 'Published', changeReview: 'Change in review', inReview: 'In review',
    draft: 'Draft', rejected: 'Rejected', empty: 'Free frame · add artwork', esc: 'Esc closes the popup · Exit returns to visitor view',
    welcome: 'Studio mode inside your room. Tap an artwork or the free frame to start.',
    platformWelcome: 'Platform view: approve requests with the artwork in room context.',
    artistWelcome: 'Artist view: your room in studio mode.',
  },
} as const;

function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]!);
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return '0x' + [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Studio mode inside the real museum, for a real signed-in session.
 *
 * Visitor entry is unchanged: without a session this class is never
 * instantiated. The role comes from the session (artist account =
 * artist, platform account = platform) and cannot be switched in the
 * UI. Every edit is persisted to the server (POST /api/studio/state,
 * debounced and queued) and the authoritative response replaces the
 * local state. Approving a request reloads the museum so the
 * published catalog, room layout and title panel rebuild from the API.
 */
export class StudioMode {
  active = false;
  private readonly role: Role;
  private view: View = 'room';
  private state: StudioState;
  private saveTimer: number | undefined;
  private saveInFlight: Promise<boolean> | null = null;
  private saveQueued = false;
  private saveDirty = false;
  private readonly acceptedHashes = new Set<string>();
  private readonly root: HTMLDivElement;
  private readonly rolesEl: HTMLDivElement;
  private readonly dockEl: HTMLElement;
  private readonly sheetEl: HTMLElement;
  private readonly overlayEl: HTMLDivElement;
  private readonly toastEl: HTMLDivElement;
  private readonly chipsEl: HTMLDivElement;
  private readonly escEl: HTMLDivElement;
  private readonly ghostRoot = new THREE.Group();
  private readonly chipEls = new Map<string, HTMLButtonElement>();
  private account: string | null = null;
  private nftCtx: NftContext | null = null;
  private formImg = '';
  private formIntent: NftIntent = 'none';
  private toastTimer: number | undefined;
  /** Selection currently previewed in the scene but not published. */
  private themePreview: RoomThemeSelection | null = null;
  private placedForRoom = -1;

  private readonly options: StudioModeOptions;

  constructor(options: StudioModeOptions) {
    this.options = options;
    this.role = options.session.role;
    this.state = options.initialState;
    this.root = document.createElement('div');
    this.root.className = 'vg-studio';
    this.root.hidden = true;
    this.root.innerHTML = `
      <div class="vg-studio__roles" aria-label="Studio view">
        <button type="button" class="on" data-role-indicator style="cursor:default" aria-disabled="true"></button>
      </div>
      <div class="vg-studio__chips"></div>
      <section class="vg-studio__sheet hidden"></section>
      <nav class="vg-studio__dock">
        <button type="button" data-view="room"></button>
        <button type="button" data-view="works"></button>
        <button type="button" data-view="requests"></button>
        <button type="button" data-action="theme"></button>
        <button type="button" data-action="share"></button>
        <button type="button" data-action="exit"></button>
        <button type="button" data-action="logout"></button>
      </nav>
      <div class="vg-studio__esc"></div>
      <div class="vg-studio__toast hidden" role="status"></div>
      <div class="vg-studio__overlay"></div>`;
    options.container.append(this.root);
    this.rolesEl = this.root.querySelector('.vg-studio__roles')!;
    this.dockEl = this.root.querySelector('.vg-studio__dock')!;
    this.sheetEl = this.root.querySelector('.vg-studio__sheet')!;
    this.overlayEl = this.root.querySelector('.vg-studio__overlay')!;
    this.toastEl = this.root.querySelector('.vg-studio__toast')!;
    this.chipsEl = this.root.querySelector('.vg-studio__chips')!;
    this.escEl = this.root.querySelector('.vg-studio__esc')!;
    this.ghostRoot.name = 'studio-ghost-frames';
    this.ghostRoot.visible = false;
    options.scene.add(this.ghostRoot);

    // The role indicator is display-only: the role is fixed by the
    // signed-in session and there is no way to switch it from here.
    this.dockEl.addEventListener('click', (event) => {
      const target = (event.target as HTMLElement).closest<HTMLElement>('button');
      if (!target) return;
      if (target.dataset.view) this.setView(target.dataset.view as View);
      else if (target.dataset.action === 'theme') this.openTheme();
      else if (target.dataset.action === 'share') this.openShare();
      else if (target.dataset.action === 'exit') this.deactivate();
      else if (target.dataset.action === 'logout') void this.logout();
    });
    document.addEventListener('keydown', (event) => {
      if (!this.active || event.key !== 'Escape') return;
      if (this.overlayEl.innerHTML) this.closeOverlay();
      else if (this.view !== 'room') this.setView('room');
    });
    onLanguageChange(() => {
      if (!this.active) return;
      this.renderChrome();
      this.rebuildChips();
      if (this.view === 'works') this.renderWorks();
      if (this.view === 'requests') this.renderRequests();
    });
    this.renderChrome();
  }

  private copy() {
    return COPY[language()];
  }

  /** After the museum loads: restore studio mode if an approval reload
   *  asked for it. Only view/artwork/toast are restored — never a role:
   *  the role always comes from the current session. */
  museumReady(): void {
    try {
      const raw = sessionStorage.getItem(STUDIO_REOPEN_KEY);
      if (!raw) return;
      sessionStorage.removeItem(STUDIO_REOPEN_KEY);
      const reopen = JSON.parse(raw) as { view?: View; artworkId?: string; toast?: string };
      this.activate(false);
      if (reopen.view) this.setView(reopen.view);
      if (reopen.artworkId) this.openArtwork(reopen.artworkId);
      if (reopen.toast) this.toast(reopen.toast);
    } catch {
      // Session storage unavailable: visitor entry stays the default.
    }
  }

  activate(announce = true): void {
    this.options.onActivate?.();
    this.active = true;
    this.root.hidden = false;
    this.ghostRoot.visible = true;
    this.view = this.role === 'platform' ? 'requests' : 'room';
    this.placedForRoom = -1;
    this.renderChrome();
    this.setView(this.view);
    this.options.controls.enabled = this.view === 'room' && !this.overlayEl.innerHTML;
    if (announce) {
      this.toast(this.role === 'platform' ? this.copy().platformWelcome : this.copy().artistWelcome);
    }
  }

  deactivate(): void {
    this.active = false;
    this.closeOverlay();
    this.sheetEl.classList.add('hidden');
    this.root.hidden = true;
    this.ghostRoot.visible = false;
    this.options.controls.enabled = true;
  }

  get isPopupOpen(): boolean {
    return Boolean(this.overlayEl.innerHTML);
  }

  /** Tap on the free frame or a studio-only ghost frame. */
  handleSceneTap(pointer: THREE.Vector2): boolean {
    if (!this.active || this.isPopupOpen || !this.canEditCurrentRoom()) return false;
    const raycaster = new THREE.Raycaster();
    this.options.camera.updateMatrixWorld();
    raycaster.setFromCamera(pointer, this.options.camera);
    const hit = raycaster.intersectObject(this.ghostRoot, true)[0];
    if (!hit) return false;
    let node: THREE.Object3D | null = hit.object;
    while (node && !node.userData.studioKind) node = node.parent;
    if (!node) return false;
    if (node.userData.studioKind === 'empty') this.openCreate();
    else this.openArtwork(String(node.userData.studioArtworkId));
    return true;
  }

  /** Called every frame from the museum loop. */
  update(): void {
    if (!this.active) return;
    const room = this.options.rooms.current;
    if (room && room.index !== this.placedForRoom) {
      this.placedForRoom = room.index;
      this.rebuildGhostFrames();
      this.rebuildChips();
    }
    this.projectChips();
  }

  /**
   * Whether studio editing surfaces (chips, ghost frames) belong in the
   * room the visitor is standing in: the platform role, or the artist
   * in their own room. An artist in someone else's room gets no chips,
   * no ghost frames and no scene editing there. When the server state
   * names its room, the surfaces stay scoped to that room.
   */
  private canEditCurrentRoom(): boolean {
    const room = this.options.rooms.current;
    if (!room) return false;
    if (this.state.room.id && room.artist.id !== this.state.room.id) return false;
    if (this.role === 'platform') return true;
    const artistId = this.options.session.artistId;
    return artistId !== null && room.artist.id === artistId;
  }

  /**
   * Persist the state on the server. Calls are debounced and queued:
   * edits made while a save is in flight trigger one follow-up save
   * with the latest state, never parallel writes. Uploaded images go
   * as data URLs inside the state; the server stores them and the
   * authoritative response (real URLs) replaces the local state.
   */
  private save(): void {
    this.saveDirty = true;
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = undefined;
      void this.flushSave();
    }, 300);
  }

  /** Send any pending save now; resolves false when the server refused. */
  private flushSave(): Promise<boolean> {
    window.clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (this.saveInFlight) {
      if (this.saveDirty) this.saveQueued = true;
      return this.saveInFlight;
    }
    if (!this.saveDirty) return Promise.resolve(true);
    this.saveInFlight = (async (): Promise<boolean> => {
      let ok = true;
      do {
        this.saveQueued = false;
        this.saveDirty = false;
        const snapshot = JSON.parse(JSON.stringify(this.state)) as StudioState;
        try {
          const authoritative = await saveStudioStateRemote(snapshot);
          this.applyAuthoritativeState(authoritative);
          ok = true;
          if (this.active) this.refreshStudioScene();
        } catch (error) {
          ok = false;
          await this.handleSaveError(error);
        }
      } while (this.saveQueued);
      return ok;
    })().finally(() => {
      this.saveInFlight = null;
    });
    return this.saveInFlight;
  }

  private async handleSaveError(error: unknown): Promise<void> {
    const es = language() === 'es';
    this.toast(es
      ? 'No se pudo guardar en el servidor. Revisá tu conexión e intentá de nuevo.'
      : 'Could not save to the server. Check your connection and try again.');
    if (error instanceof StudioApiError && (error.status === 401 || error.status === 403)) {
      // Session expired or no longer authorized: reload the state from
      // the server; if that is refused too, fall back to a clean
      // visitor reload (no session, no studio button).
      try {
        const remote = await fetchStudioState();
        this.applyAuthoritativeState(remote.state);
        if (this.active) this.refreshStudioScene();
      } catch {
        this.clearStudioStorage();
        location.reload();
      }
    }
  }

  /**
   * Replace the local state with the authoritative server state, in
   * place: artwork/request objects keep their identity so popups that
   * captured one keep editing the live object, while every field
   * (including image URLs the server stored) becomes the server's.
   */
  private applyAuthoritativeState(next: StudioState): void {
    Object.assign(this.state.room, next.room);
    const reconcile = <T extends { id: string }>(current: T[], incoming: T[]): void => {
      const byId = new Map(current.map((item) => [item.id, item]));
      const merged = incoming.map((item) => {
        const existing = byId.get(item.id);
        if (existing) {
          Object.assign(existing, item);
          return existing;
        }
        return item;
      });
      current.splice(0, current.length, ...merged);
    };
    reconcile(this.state.artworks, next.artworks);
    reconcile(this.state.requests, next.requests);
  }

  private clearStudioStorage(): void {
    for (const storage of [localStorage, sessionStorage]) {
      try {
        for (let index = storage.length - 1; index >= 0; index -= 1) {
          const key = storage.key(index);
          if (key?.startsWith('vg-studio-')) storage.removeItem(key);
        }
      } catch {
        // Storage blocked: the reload still lands as a visitor.
      }
    }
  }

  /** Dock "Cerrar sesión": flush pending edits, end the real session,
   *  drop every vg-studio-* local trace and reload as a visitor. */
  private async logout(): Promise<void> {
    await this.flushSave();
    try {
      await logoutStudioSession();
    } catch (error) {
      if (!(error instanceof StudioApiError && error.status === 401)) {
        this.toast(language() === 'es'
          ? 'No se pudo cerrar la sesión. Intentá de nuevo.'
          : 'Could not log out. Please try again.');
        return;
      }
      // 401: the session is already gone; continue to the clean reload.
    }
    this.clearStudioStorage();
    location.reload();
  }

  private artwork(id: string): StudioArtwork | undefined {
    return this.state.artworks.find((artwork) => artwork.id === id);
  }

  private pendingFor(id: string): StudioRequest | undefined {
    return this.state.requests.find((request) => request.artworkId === id && request.status === 'review');
  }

  private chipFor(artwork: StudioArtwork): [string, string] {
    const copy = this.copy();
    if (artwork.status === 'published' && this.pendingFor(artwork.id)) return [copy.changeReview, 'rev'];
    if (artwork.status === 'published') return [copy.published, 'ok'];
    if (artwork.status === 'review') return [copy.inReview, 'rev'];
    if (artwork.status === 'rejected') return [copy.rejected, 'rej'];
    return [copy.draft, 'draft'];
  }

  private toast(message: string): void {
    this.toastEl.textContent = message;
    this.toastEl.classList.remove('hidden');
    window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.toastEl.classList.add('hidden'), 5200);
  }

  private renderChrome(): void {
    const copy = this.copy();
    // Fixed-role indicator only; it is not a switch.
    this.rolesEl.querySelector('[data-role-indicator]')!.textContent =
      this.role === 'platform' ? copy.platform : copy.artist;
    const labels: Record<View, string> = { room: copy.room, works: copy.works, requests: copy.requests };
    this.dockEl.querySelectorAll('[data-view]').forEach((button) => {
      const view = (button as HTMLElement).dataset.view as View;
      const badge = view === 'requests' ? this.requestBadge() : 0;
      button.innerHTML = `${esc(labels[view])}${badge ? `<span class="vg-studio__badge">${badge}</span>` : ''}`;
      button.classList.toggle('on', view === this.view);
    });
    const themeButton = this.dockEl.querySelector<HTMLElement>('[data-action="theme"]')!;
    themeButton.textContent = language() === 'es' ? 'Estética' : 'Aesthetics';
    themeButton.hidden = this.role !== 'artist';
    this.dockEl.querySelector('[data-action="share"]')!.textContent = copy.share;
    this.dockEl.querySelector('[data-action="exit"]')!.textContent = copy.exit;
    this.dockEl.querySelector('[data-action="logout"]')!.textContent = copy.logout;
    this.escEl.textContent = copy.esc;
  }

  private requestBadge(): number {
    return this.role === 'platform'
      ? this.state.requests.filter((request) => request.status === 'review').length
      : this.state.requests.filter((request) => request.status !== 'review' && !request.seen).length;
  }

  private setView(view: View): void {
    this.view = view;
    this.renderChrome();
    if (view === 'room') this.sheetEl.classList.add('hidden');
    else if (view === 'works') this.renderWorks();
    else this.renderRequests();
    this.options.controls.enabled = view === 'room' && !this.isPopupOpen;
    this.rebuildChips();
  }

  /* ---------- Ghost frames and projected chips over the real room ---------- */

  private freeSlots(): { wall: WallId; position: number }[] {
    const room = this.options.rooms.current;
    if (!room) return [];
    const slots: { wall: WallId; position: number }[] = [];
    const wallOrder: WallId[] = ['nord', 'est', 'ovest', 'sud'];
    for (const wall of wallOrder) {
      if (!room.layout.artWalls.includes(wall)) continue;
      const length = wall === 'nord' || wall === 'sud' ? room.layout.width : room.layout.depth;
      const occupied = room.layout.placed
        .filter((placed) => placed.wall === wall)
        .map((placed) => [placed.position - placed.artwork.width / 2 - 0.35, placed.position + placed.artwork.width / 2 + 0.8] as const)
        .sort((a, b) => a[0] - b[0]);
      let cursor = -length / 2 + 0.85;
      const gaps: [number, number][] = [];
      for (const [start, end] of occupied) {
        if (start > cursor) gaps.push([cursor, start]);
        cursor = Math.max(cursor, end);
      }
      if (cursor < length / 2 - 0.85) gaps.push([cursor, length / 2 - 0.85]);
      for (const [start, end] of gaps) {
        for (let center = start + 0.75; center + 0.75 <= end; center += 1.65) {
          slots.push({ wall, position: center });
        }
      }
    }
    return slots;
  }

  private frameGroup(kind: 'empty' | 'ghost', artwork?: StudioArtwork): THREE.Group {
    const group = new THREE.Group();
    group.userData.studioKind = kind;
    if (artwork) group.userData.studioArtworkId = artwork.id;
    const width = 1.18;
    const height = 0.86;
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 374;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = kind === 'empty' ? '#171221' : '#241d33';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = '#c9a959';
    ctx.lineWidth = 4;
    ctx.setLineDash(kind === 'empty' ? [14, 10] : []);
    ctx.strokeRect(18, 18, canvas.width - 36, canvas.height - 36);
    ctx.setLineDash([]);
    ctx.fillStyle = '#f0e2bc';
    ctx.textAlign = 'center';
    if (kind === 'empty') {
      ctx.font = '300 120px "Source Sans 3", sans-serif';
      ctx.fillText('+', canvas.width / 2, 190);
      ctx.font = '600 34px "Source Sans 3", sans-serif';
      ctx.fillText(language() === 'es' ? 'Agregar obra' : 'Add artwork', canvas.width / 2, 270);
    } else {
      ctx.font = '600 38px "Cormorant Garamond", Georgia, serif';
      ctx.fillText(artwork?.title ?? '', canvas.width / 2, 190, canvas.width - 80);
    }
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const plane = new THREE.Mesh(
      new THREE.PlaneGeometry(width, height),
      new THREE.MeshBasicMaterial({ map: texture, transparent: kind === 'ghost', opacity: kind === 'ghost' ? 0.92 : 1 }),
    );
    plane.position.z = 0.028;
    group.add(plane);
    if (kind === 'ghost' && artwork?.img) {
      new THREE.TextureLoader().load(studioImageUrl(artwork.img), (imageTexture) => {
        imageTexture.colorSpace = THREE.SRGBColorSpace;
        (plane.material as THREE.MeshBasicMaterial).map = imageTexture;
        (plane.material as THREE.MeshBasicMaterial).needsUpdate = true;
        texture.dispose();
      });
    }
    const frameSpec = frameMaterial((this.themePreview ?? this.publishedTheme()).frame);
    const gold = new THREE.MeshStandardMaterial({ color: frameSpec.color, metalness: frameSpec.metalness, roughness: frameSpec.roughness });
    const bar = (x: number, y: number, w: number, h: number) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, 0.06), gold);
      mesh.position.set(x, y, 0.03);
      group.add(mesh);
    };
    bar(0, height / 2 + 0.035, width + 0.14, 0.07);
    bar(0, -height / 2 - 0.035, width + 0.14, 0.07);
    bar(-width / 2 - 0.035, 0, 0.07, height + 0.14);
    bar(width / 2 + 0.035, 0, 0.07, height + 0.14);
    return group;
  }

  private rebuildGhostFrames(): void {
    for (const child of [...this.ghostRoot.children]) {
      this.ghostRoot.remove(child);
      child.traverse((object) => {
        if (object instanceof THREE.Mesh) {
          object.geometry.dispose();
          const material = object.material as THREE.MeshBasicMaterial;
          material.map?.dispose();
          material.dispose();
        }
      });
    }
    const room = this.options.rooms.current;
    const roomObject = room ? this.options.rooms.roomOf(room.index) : null;
    if (!room || !roomObject || !this.canEditCurrentRoom()) return;
    const slots = this.freeSlots();
    const unpublished = this.state.artworks.filter((artwork) => artwork.status !== 'published');
    const placements: { kind: 'empty' | 'ghost'; artwork?: StudioArtwork }[] = [
      ...unpublished.map((artwork) => ({ kind: 'ghost' as const, artwork })),
      ...(this.role === 'artist' ? [{ kind: 'empty' as const }] : []),
    ];
    placements.slice(0, slots.length).forEach((placement, index) => {
      const slot = slots[index];
      const wall = roomObject.walls[slot.wall];
      const group = this.frameGroup(placement.kind, placement.artwork);
      group.position.copy(wall.center).addScaledVector(wall.right, slot.position).setY(1.55);
      group.quaternion.setFromRotationMatrix(
        new THREE.Matrix4().makeBasis(wall.right, new THREE.Vector3(0, 1, 0), wall.normal),
      );
      this.ghostRoot.add(group);
    });
  }

  private publishedGroups(): Map<string, THREE.Object3D> {
    const groups = new Map<string, THREE.Object3D>();
    this.options.rooms.artworksRoot.traverse((object) => {
      if (object.userData.artwork) groups.set(artworkOf(object).id, object);
    });
    return groups;
  }

  private rebuildChips(): void {
    this.chipsEl.replaceChildren();
    this.chipEls.clear();
    if (!this.active || !this.canEditCurrentRoom()) return;
    const addChip = (key: string, label: string, cls: string, onClick: () => void) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `vg-studio__chip ${cls}`;
      chip.textContent = label;
      chip.addEventListener('click', onClick);
      this.chipsEl.append(chip);
      this.chipEls.set(key, chip);
    };
    for (const artwork of this.state.artworks) {
      const [label, cls] = this.chipFor(artwork);
      addChip(`art:${artwork.id}`, artwork.sold && artwork.status === 'published' ? `${label} · ${language() === 'es' ? 'Vendida' : 'Sold'}` : label, cls, () => this.openArtwork(artwork.id));
    }
    if (this.role === 'artist') addChip('empty', this.copy().empty, 'empty', () => this.openCreate());
    this.projectChips();
  }

  private projectChips(): void {
    const hideAll = !this.active || this.isPopupOpen || this.view !== 'room';
    const groups = this.publishedGroups();
    const ghostById = new Map<string, THREE.Object3D>();
    let emptyGroup: THREE.Object3D | undefined;
    for (const child of this.ghostRoot.children) {
      if (child.userData.studioKind === 'ghost') ghostById.set(String(child.userData.studioArtworkId), child);
      if (child.userData.studioKind === 'empty') emptyGroup = child;
    }
    const place = (chip: HTMLButtonElement | undefined, object: THREE.Object3D | undefined, yOffset: number) => {
      if (!chip) return;
      if (hideAll || !object) {
        chip.hidden = true;
        return;
      }
      const world = object.localToWorld(new THREE.Vector3(0, yOffset, 0.08));
      const projected = world.clone().project(this.options.camera);
      const toObject = world.clone().sub(this.options.camera.position);
      const facing = new THREE.Vector3();
      this.options.camera.getWorldDirection(facing);
      const visible = projected.z < 1 && Math.abs(projected.x) < 1.05 && Math.abs(projected.y) < 1.05 && facing.dot(toObject) > 0;
      chip.hidden = !visible;
      if (visible) {
        chip.style.left = `${((projected.x + 1) / 2) * this.options.container.clientWidth}px`;
        chip.style.top = `${((1 - projected.y) / 2) * this.options.container.clientHeight}px`;
      }
    };
    for (const artwork of this.state.artworks) {
      const object = groups.get(artwork.id) ?? ghostById.get(artwork.id);
      place(this.chipEls.get(`art:${artwork.id}`), object, -(artwork.height / 2) - 0.18);
    }
    place(this.chipEls.get('empty'), emptyGroup, -0.68);
  }

  private focusArtwork(id: string): void {
    const object = this.publishedGroups().get(id)
      ?? this.ghostRoot.children.find((child) => child.userData.studioArtworkId === id);
    if (!object) return;
    const center = object.getWorldPosition(new THREE.Vector3());
    const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(object.getWorldQuaternion(new THREE.Quaternion()));
    this.options.camera.position.copy(center).addScaledVector(normal, 2.7).setY(1.55);
    this.options.camera.lookAt(center.x, 1.45, center.z);
  }

  /* ---------- Overlay popups ---------- */

  private openOverlay(html: string): void {
    this.overlayEl.innerHTML = `
      <div class="vg-studio__scrim" data-close></div>
      <div class="vg-studio__popup" role="dialog" aria-modal="true">
        <button type="button" class="vg-studio__close" data-close aria-label="${language() === 'es' ? 'Cerrar' : 'Close'}">✕</button>
        ${html}
      </div>`;
    this.overlayEl.querySelectorAll('[data-close]').forEach((element) => {
      element.addEventListener('click', () => this.closeOverlay());
    });
    this.options.controls.enabled = false;
    this.options.controls.unlock();
    this.projectChips();
  }

  private closeOverlay(): void {
    this.overlayEl.innerHTML = '';
    this.nftCtx = null;
    this.revertThemePreview();
    if (this.active) this.options.controls.enabled = this.view === 'room';
    this.projectChips();
  }

  private confirmSent(title: string, body: string): void {
    const es = language() === 'es';
    this.openOverlay(`
      <div class="vg-studio__confirm">
        <div class="vg-studio__tick">✓</div>
        <div class="vg-studio__eyebrow">${es ? 'Solicitud enviada' : 'Request sent'}</div>
        <h2>${esc(title)}</h2>
        <p class="vg-studio__sub">${body}</p>
        <button type="button" class="vg-studio__btn" data-confirm-room>${es ? 'Ver mi sala' : 'View my room'}</button>
        <button type="button" class="vg-studio__btn ghost" data-confirm-requests>${es ? 'Ver en Solicitudes' : 'View in Requests'}</button>
      </div>`);
    this.overlayEl.querySelector('[data-confirm-room]')!.addEventListener('click', () => {
      this.closeOverlay();
      this.setView('room');
    });
    this.overlayEl.querySelector('[data-confirm-requests]')!.addEventListener('click', () => {
      this.closeOverlay();
      this.setView('requests');
    });
  }

  private frameHtml(artwork: StudioArtwork | null, previewImg = ''): string {
    const img = previewImg || (artwork ? studioImageUrl(artwork.img) : '');
    const chip = artwork ? this.chipFor(artwork) : null;
    return `<div class="vg-studio__frame" data-preview-frame>
      ${img
        ? `<img src="${esc(img)}" alt="${esc(artwork?.title ?? '')}">`
        : `<div class="vg-studio__emptyframe"><div class="vg-studio__plus">+</div><span>${language() === 'es' ? 'Subí la imagen de tu obra' : 'Upload your artwork image'}</span></div>`}
      ${chip ? `<span class="vg-studio__chip ${chip[1]}">${esc(chip[0])}</span>` : ''}
    </div>`;
  }

  private intentSeg(current: NftIntent): string {
    const labels: [NftIntent, string][] = language() === 'es'
      ? [['none', 'Sin NFT'], ['certificate', 'Certificado'], ['license', 'Licencia']]
      : [['none', 'No NFT'], ['certificate', 'Certificate'], ['license', 'Licence']];
    return `<div class="vg-studio__seg">${labels.map(([value, label]) =>
      `<button type="button" data-intent="${value}" class="${current === value ? 'on' : ''}">${label}</button>`).join('')}</div>`;
  }

  private bindIntent(): void {
    this.overlayEl.querySelectorAll('[data-intent]').forEach((button) => {
      button.addEventListener('click', () => {
        this.formIntent = (button as HTMLElement).dataset.intent as NftIntent;
        this.overlayEl.querySelectorAll('[data-intent]').forEach((other) => other.classList.toggle('on', other === button));
      });
    });
  }

  /** Two big touch targets for adding an image: take a photo with the
   *  phone camera (rear camera for artworks, front for the artist
   *  photo) or pick an existing file. The capture attribute is the
   *  iOS/Android-compatible way to open the camera straight from the
   *  browser; on desktop it falls back to the normal file picker. */
  private imagePickerHtml(inputId: string, capture: 'environment' | 'user' = 'environment'): string {
    const es = language() === 'es';
    const cameraIcon = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>';
    const galleryIcon = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>';
    return `<div class="vg-studio__imgbtns">
      <label class="vg-studio__imgbtn primary" for="${inputId}-camera">${cameraIcon}<span>${es ? 'Sacar foto' : 'Take photo'}</span></label>
      <label class="vg-studio__imgbtn" for="${inputId}">${galleryIcon}<span>${es ? 'Elegir de galería' : 'Choose from gallery'}</span></label>
      <input type="file" id="${inputId}-camera" accept="image/*" capture="${capture}" class="vg-studio__filehidden" aria-label="${es ? 'Sacar foto con la cámara' : 'Take a photo with the camera'}">
      <input type="file" id="${inputId}" accept="image/*" class="vg-studio__filehidden" aria-label="${es ? 'Elegir imagen de la galería' : 'Choose an image from the gallery'}">
    </div>`;
  }

  private bindImageInput(inputId: string, onImage: (dataUrl: string) => void): void {
    // Both the gallery input and the camera input feed the same
    // preview/review flow with the same size and format handling.
    for (const id of [inputId, `${inputId}-camera`]) {
      const input = this.overlayEl.querySelector<HTMLInputElement>(`#${id}`);
      input?.addEventListener('change', () => {
        const file = input.files?.[0];
        if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const image = new Image();
        image.onload = () => {
          const scale = Math.min(1, 900 / Math.max(image.width, image.height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.round(image.width * scale);
          canvas.height = Math.round(image.height * scale);
          canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
          onImage(canvas.toDataURL('image/jpeg', 0.82));
        };
        image.src = String(reader.result);
      };
        reader.readAsDataURL(file);
      });
    }
  }

  private openCreate(): void {
    if (this.role !== 'artist') return;
    this.artworkForm(null, true);
  }

  private artworkForm(artwork: StudioArtwork | null, isNew: boolean): void {
    const es = language() === 'es';
    this.formImg = artwork?.img ?? '';
    this.formIntent = artwork?.nftIntent ?? 'none';
    const value = (field: keyof StudioArtwork) => esc(artwork?.[field] ?? '');
    this.openOverlay(`
      <div class="vg-studio__cols">
        <div class="vg-studio__artcol">
          ${this.frameHtml(artwork, this.formImg ? studioImageUrl(this.formImg) : '')}
          <div class="vg-studio__plaque"><b>${es ? 'Así se vería en tu sala' : 'How it would look in your room'}</b><span>${es ? 'Marco dorado · luz de sala' : 'Gold frame · gallery light'}</span></div>
          <span class="vg-studio__label" style="text-align:left">${es ? 'Imagen de la obra' : 'Artwork image'}</span>
          ${this.imagePickerHtml('vg-img-file')}
        </div>
        <div class="vg-studio__formcol">
          <div class="vg-studio__eyebrow">${isNew ? (es ? 'Nueva obra' : 'New artwork') : (es ? 'Editar ficha' : 'Edit record')}</div>
          <h2>${isNew ? (es ? 'Colgá una obra nueva' : 'Hang a new artwork') : esc(artwork!.title)}</h2>
          <p class="vg-studio__sub">${isNew
            ? (es ? 'Completá la ficha. Al enviar, la obra entra a revisión y se cuelga en tu sala cuando sea aprobada.' : 'Complete the record. On submit, the artwork enters review and hangs in your room once approved.')
            : (es ? 'El cambio se revisa sin bajar la obra publicada. La versión actual sigue visible hasta que el cambio se apruebe.' : 'The change is reviewed without taking the published artwork down. The current version stays visible until approval.')}</p>
          <label class="vg-studio__label" for="vg-f-title">${es ? 'Título' : 'Title'}</label>
          <input type="text" id="vg-f-title" value="${value('title')}" placeholder="${es ? 'Título de la obra' : 'Artwork title'}">
          <div class="vg-studio__frow">
            <div><label class="vg-studio__label" for="vg-f-tech">${es ? 'Técnica' : 'Technique'}</label>
            <input type="text" id="vg-f-tech" value="${value('technique')}" placeholder="${es ? 'Óleo sobre lienzo' : 'Oil on canvas'}"></div>
            <div><label class="vg-studio__label" for="vg-f-year">${es ? 'Año' : 'Year'}</label>
            <input type="text" id="vg-f-year" value="${value('year')}" placeholder="2026"></div>
          </div>
          <label class="vg-studio__label" for="vg-f-desc">${es ? 'Descripción' : 'Description'}</label>
          <textarea id="vg-f-desc" placeholder="${es ? 'Qué cuenta esta obra' : 'What this artwork tells'}">${value('desc')}</textarea>
          <div class="vg-studio__frow">
            <div><label class="vg-studio__label" for="vg-f-price">${es ? 'Precio (opcional)' : 'Price (optional)'}</label>
            <input type="text" id="vg-f-price" value="${value('price')}" placeholder="USD 850"></div>
            <div><label class="vg-studio__label">NFT (${es ? 'opcional' : 'optional'})</label>${this.intentSeg(this.formIntent)}</div>
          </div>
          <button type="button" class="vg-studio__btn" id="vg-send-review">${es ? 'Enviar a revisión' : 'Send for review'}</button>
          ${isNew ? `<button type="button" class="vg-studio__btn ghost" id="vg-save-draft">${es ? 'Guardar como borrador' : 'Save as draft'}</button>` : ''}
          <p class="vg-studio__note">${es ? 'El NFT se puede crear recién cuando la obra esté aprobada. Regalías en reventa (6% artista, 1% plataforma).' : 'The NFT can only be created once the artwork is approved. Resale royalties (6% artist, 1% platform).'}</p>
        </div>
      </div>`);
    this.bindIntent();
    this.bindImageInput('vg-img-file', (dataUrl) => {
      this.formImg = dataUrl;
      const frame = this.overlayEl.querySelector('[data-preview-frame]');
      if (frame) frame.innerHTML = `<img src="${dataUrl}" alt="">`;
    });
    const field = (id: string) => this.overlayEl.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`)!.value.trim();
    const collect = () => ({
      title: field('vg-f-title'), technique: field('vg-f-tech'), year: field('vg-f-year'),
      desc: field('vg-f-desc'), price: field('vg-f-price'), img: this.formImg, nftIntent: this.formIntent,
    });
    this.overlayEl.querySelector('#vg-send-review')!.addEventListener('click', () => {
      const data = collect();
      if (!data.title) return this.toast(es ? 'Poné un título para enviar la obra a revisión.' : 'Add a title before sending for review.');
      if (isNew && !data.img) return this.toast(es ? 'Subí la imagen de la obra para enviarla a revisión.' : 'Upload the artwork image before sending for review.');
      if (isNew) {
        const id = `obra-${Date.now()}`;
        this.state.artworks.push({ id, ...data, status: 'review', sold: false, nft: null, note: '', width: 1.3, height: 0.95 });
        this.state.requests.unshift({ id: `req-${Date.now()}`, type: 'artwork-new', artworkId: id, status: 'review', at: Date.now(), note: '', payload: null });
        this.save();
        this.refreshStudioScene();
        this.confirmSent(
          es ? 'Tu obra entró a revisión' : 'Your artwork entered review',
          es
            ? `«${esc(data.title)}» quedó en la sala con chip <b>EN REVISIÓN</b>, visible solo para vos y para la plataforma. Cuando sea aprobada se cuelga para el público.`
            : `“${esc(data.title)}” is in the room with an <b>IN REVIEW</b> chip, visible only to you and the platform. Once approved it hangs for the public.`,
        );
      } else if (artwork) {
        this.state.requests = this.state.requests.filter((request) => !(request.artworkId === artwork.id && request.status === 'review'));
        if (artwork.status === 'draft' || artwork.status === 'rejected') {
          Object.assign(artwork, data);
          artwork.status = 'review';
          artwork.note = '';
          this.state.requests.unshift({ id: `req-${Date.now()}`, type: 'artwork-new', artworkId: artwork.id, status: 'review', at: Date.now(), note: '', payload: null });
        } else {
          this.state.requests.unshift({ id: `req-${Date.now()}`, type: 'artwork-edit', artworkId: artwork.id, status: 'review', at: Date.now(), note: '', payload: { ...data } });
        }
        this.save();
        this.refreshStudioScene();
        this.confirmSent(
          es ? 'Cambio enviado a revisión' : 'Change sent for review',
          es
            ? `La ficha publicada de «${esc(artwork.title)}» sigue visible. El cambio se aplica cuando la plataforma lo apruebe.`
            : `The published record for “${esc(artwork.title)}” stays visible. The change applies once the platform approves it.`,
        );
      }
    });
    this.overlayEl.querySelector('#vg-save-draft')?.addEventListener('click', () => {
      const data = collect();
      if (!data.title) return this.toast(es ? 'Poné un título para guardar el borrador.' : 'Add a title to save the draft.');
      this.state.artworks.push({ id: `obra-${Date.now()}`, ...data, status: 'draft', sold: false, nft: null, note: '', width: 1.3, height: 0.95 });
      this.save();
      this.refreshStudioScene();
      this.closeOverlay();
      this.toast(es ? 'Borrador guardado en tu sala. Solo lo ves vos.' : 'Draft saved in your room. Only you can see it.');
    });
  }

  private refreshStudioScene(): void {
    // Preserve sheet scroll: an authoritative-state refresh after an
    // async save must not yank the artist back to the top on mobile.
    const sheetScroll = this.sheetEl.scrollTop;
    this.rebuildGhostFrames();
    this.rebuildChips();
    this.renderChrome();
    if (this.view === 'works') this.renderWorks();
    if (this.view === 'requests') this.renderRequests();
    this.sheetEl.scrollTop = sheetScroll;
  }

  /** Open a studio artwork popup. Returns false when the artwork is not
   *  part of this session's room (e.g. an artist tapping a painting in
   *  someone else's room), so the caller can fall back to the normal
   *  visitor detail instead of swallowing the tap. */
  openArtwork(id: string): boolean {
    const artwork = this.artwork(id);
    if (!artwork) return false;
    const es = language() === 'es';
    const [chip] = this.chipFor(artwork);
    const approved = artwork.status === 'published';
    const nftLabel = artwork.nft ? (es ? 'NFT creado' : 'NFT created') : approved ? (es ? 'Crear NFT' : 'Create NFT') : (es ? 'NFT al aprobarse' : 'NFT after approval');
    const nftDesc = artwork.nft
      ? (es ? `Token en ${artwork.nft.chain === 'baseSepolia' ? 'Base Sepolia' : 'Avalanche Fuji'} (testnet). Regalías 6+1 en reventas.` : `Token on ${artwork.nft.chain === 'baseSepolia' ? 'Base Sepolia' : 'Avalanche Fuji'} (testnet). 6+1 resale royalties.`)
      : approved
        ? (es ? 'Certificado de autenticidad o licencia, 6+1 en reventas. Obra aprobada, lista para mintear.' : 'Authenticity certificate or licence, 6+1 on resales. Approved artwork, ready to mint.')
        : (es ? 'El NFT se habilita cuando la plataforma apruebe la obra.' : 'The NFT unlocks once the platform approves the artwork.');
    this.openOverlay(`
      <div class="vg-studio__cols">
        <div class="vg-studio__artcol">
          ${this.frameHtml(artwork)}
          <div class="vg-studio__plaque"><b>${esc(artwork.title)}</b><span>${es ? 'Sala' : 'Room'} ${esc(this.state.room.title)}</span></div>
        </div>
        <div class="vg-studio__formcol">
          <div class="vg-studio__eyebrow">${es ? 'Obra' : 'Artwork'} ${esc(chip.toLowerCase())}</div>
          <h2>${esc(artwork.title)}</h2>
          <p class="vg-studio__sub">${esc(artwork.technique)}${artwork.year ? ` · ${esc(artwork.year)}` : ''}${artwork.price ? ` · ${esc(artwork.price)}` : ''}${approved
            ? (es ? ' · visible en tu sala y en tu link.' : ' · visible in your room and your link.')
            : (es ? ' · visible solo para vos y la plataforma.' : ' · visible only to you and the platform.')}</p>
          ${artwork.desc ? `<p class="vg-studio__sub" style="margin-top:8px">${esc(artwork.desc)}</p>` : ''}
          ${artwork.note ? `<div class="vg-studio__status"><b>${es ? 'Nota de la plataforma:' : 'Platform note:'}</b> ${esc(artwork.note)}</div>` : ''}
          ${this.role === 'artist' ? `
            <div class="vg-studio__actions">
              <button type="button" class="vg-studio__action" id="vg-act-edit"><b>${es ? 'Editar ficha' : 'Edit record'}</b><span>${es ? 'Precio, técnica, descripción. El cambio se revisa sin bajar la obra publicada.' : 'Price, technique, description. Reviewed without taking the published artwork down.'}</span></button>
              <button type="button" class="vg-studio__action hl" id="vg-act-nft" ${approved ? '' : 'disabled'}><b>${nftLabel}</b><span>${nftDesc}</span></button>
              <button type="button" class="vg-studio__action" id="vg-act-share"><b>${es ? 'Compartir sala' : 'Share room'}</b><span>${es ? 'Link directo por WhatsApp, Telegram e Instagram.' : 'Direct link via WhatsApp, Telegram and Instagram.'}</span></button>
              <button type="button" class="vg-studio__action" id="vg-act-sold"><b>${artwork.sold ? (es ? 'Quitar vendida' : 'Remove sold mark') : (es ? 'Marcar vendida' : 'Mark as sold')}</b><span>${artwork.sold ? (es ? 'Vuelve a estar disponible en la ficha.' : 'Available again on the record.') : (es ? 'Queda en la sala con sello VENDIDA.' : 'Stays in the room with a SOLD stamp.')}</span></button>
            </div>
            ${artwork.status === 'draft' || artwork.status === 'rejected' ? `<button type="button" class="vg-studio__btn" id="vg-act-send">${es ? 'Enviar a revisión' : 'Send for review'}</button>` : ''}
            <button type="button" class="vg-studio__btn ghost" data-back-room>${es ? 'Volver a la sala' : 'Back to the room'}</button>`
          : `
            <p class="vg-studio__note">${es ? 'Estás en la vista plataforma. Las solicitudes pendientes se revisan desde Solicitudes, con la obra en contexto de sala.' : 'You are in the platform view. Pending requests are reviewed from Requests, with the artwork in room context.'}</p>
            <button type="button" class="vg-studio__btn" id="vg-act-queue">${es ? 'Ir a la cola de revisión' : 'Go to the review queue'}</button>
            <button type="button" class="vg-studio__btn ghost" data-back-room>${es ? 'Volver a la sala' : 'Back to the room'}</button>`}
        </div>
      </div>`);
    this.overlayEl.querySelector('[data-back-room]')!.addEventListener('click', () => this.closeOverlay());
    if (this.role === 'artist') {
      this.overlayEl.querySelector('#vg-act-edit')!.addEventListener('click', () => this.artworkForm(artwork, false));
      this.overlayEl.querySelector('#vg-act-nft')!.addEventListener('click', () => this.openNft(artwork));
      this.overlayEl.querySelector('#vg-act-share')!.addEventListener('click', () => this.openShare());
      this.overlayEl.querySelector('#vg-act-sold')!.addEventListener('click', () => {
        artwork.sold = !artwork.sold;
        this.save();
        void this.reloadReopening({ view: 'room', artworkId: artwork.id, toast: artwork.sold
          ? (es ? 'Obra marcada como vendida.' : 'Artwork marked as sold.')
          : (es ? 'Sello de vendida retirado.' : 'Sold stamp removed.') });
      });
      this.overlayEl.querySelector('#vg-act-send')?.addEventListener('click', () => {
        artwork.status = 'review';
        artwork.note = '';
        this.state.requests.unshift({ id: `req-${Date.now()}`, type: 'artwork-new', artworkId: artwork.id, status: 'review', at: Date.now(), note: '', payload: null });
        this.save();
        this.refreshStudioScene();
        this.confirmSent(
          es ? 'Tu obra entró a revisión' : 'Your artwork entered review',
          es ? `«${esc(artwork.title)}» quedó con chip <b>EN REVISIÓN</b>. Cuando sea aprobada se cuelga para el público.`
             : `“${esc(artwork.title)}” now carries an <b>IN REVIEW</b> chip. Once approved it hangs for the public.`,
        );
      });
    } else {
      this.overlayEl.querySelector('#vg-act-queue')!.addEventListener('click', () => {
        this.closeOverlay();
        this.setView('requests');
      });
    }
    return true;
  }

  /** Reload so the real catalog rebuilds (approval, sold stamp), but
   *  only after the edit is safely persisted on the server. If the
   *  save was refused, stay put with the error toast instead of
   *  reloading the change away. The reopen marker carries no role. */
  private async reloadReopening(reopen: { view: View; artworkId?: string; toast?: string }): Promise<void> {
    if (!(await this.flushSave())) {
      this.closeOverlay();
      this.refreshStudioScene();
      return;
    }
    try {
      sessionStorage.setItem(STUDIO_REOPEN_KEY, JSON.stringify(reopen));
    } catch {
      // Reload still shows the updated published catalog as visitor.
    }
    location.reload();
  }


  /* ---------- Room aesthetics: curated themes + custom mix ---------- */

  private publishedTheme(): RoomThemeSelection {
    return this.state.room.theme ?? { ...DEFAULT_ROOM_THEME };
  }

  private previewTheme(selection: RoomThemeSelection): void {
    this.themePreview = selection;
    const artistId = this.state.room.id ?? this.options.session.artistId;
    if (artistId) this.options.rooms.applyTheme(artistId, selection);
    this.rebuildGhostFrames();
  }

  private revertThemePreview(): void {
    if (!this.themePreview) return;
    this.themePreview = null;
    const artistId = this.state.room.id ?? this.options.session.artistId;
    if (artistId) this.options.rooms.applyTheme(artistId, this.publishedTheme());
    this.rebuildGhostFrames();
  }

  private themeSwatch(selection: Omit<RoomThemeSelection, 'themeId'>): string {
    const wall = wallMaterial(selection.wall).color;
    const floor = floorMaterial(selection.floor).color;
    const frame = frameMaterial(selection.frame).color;
    const ceiling = ceilingMaterial(selection.ceiling).color;
    return `<span class="vg-studio__themeswatch" style="background:linear-gradient(180deg, ${ceiling} 0 14%, ${wall} 14% 78%, ${floor} 78% 100%)">
      <i style="border-color:${frame}"></i></span>`;
  }

  private openTheme(): void {
    if (this.role !== 'artist') return;
    const es = language() === 'es';
    const published = this.publishedTheme();
    let custom = { ...(this.state.room.themeDraft ?? published) };
    const pendingTheme = this.state.requests.some(
      (request) => request.type === 'room-edit' && request.status === 'review' && request.payload?.themeFrame,
    );
    const materialRow = (
      label: string,
      part: 'frame' | 'wall' | 'ceiling' | 'floor',
      materials: readonly { id: string; name: { es: string; en: string }; color: string }[],
    ) => `
      <div class="vg-studio__label">${label}</div>
      <div class="vg-studio__swatches" data-part="${part}">
        ${materials.map((material) => `
          <button type="button" data-material="${material.id}" class="${custom[part] === material.id ? 'on' : ''}"
            title="${esc(es ? material.name.es : material.name.en)}" aria-label="${esc(es ? material.name.es : material.name.en)}">
            <i style="background:${material.color}"></i><span>${esc(es ? material.name.es : material.name.en)}</span>
          </button>`).join('')}
      </div>`;
    this.openOverlay(`
      <div class="vg-studio__theme">
        <div class="vg-studio__eyebrow">${es ? 'Estética de la sala' : 'Room aesthetics'}</div>
        <h2>${es ? 'Tu sala, tu atmósfera' : 'Your room, your atmosphere'}</h2>
        <p class="vg-studio__sub">${es
          ? 'La sala se actualiza en vivo detrás de este popup. Un tema curado se aplica al instante; una mezcla propia entra a revisión y el visitante sigue viendo la estética actual.'
          : 'The room updates live behind this popup. A curated theme applies instantly; your own mix enters review and visitors keep seeing the current aesthetics.'}</p>
        ${pendingTheme ? `<p class="vg-studio__note warn">${es ? 'Ya tenés una mezcla en revisión. Aplicar un tema curado la reemplaza.' : 'You already have a mix in review. Applying a curated theme replaces it.'}</p>` : ''}
        <div class="vg-studio__themegrid">
          ${ROOM_THEMES.map((theme) => `
            <button type="button" class="vg-studio__themecard ${published.themeId === theme.id ? 'on' : ''}" data-theme="${theme.id}">
              ${this.themeSwatch(theme.selection)}
              <b>${esc(es ? theme.name.es : theme.name.en)}${theme.featured ? ` <em>${es ? 'Destacado' : 'Featured'}</em>` : ''}</b>
              <span>${esc(es ? theme.tagline.es : theme.tagline.en)}</span>
              ${published.themeId === theme.id ? `<span class="vg-studio__pill ok">${es ? 'Actual' : 'Current'}</span>` : ''}
            </button>`).join('')}
        </div>
        <h3 class="vg-studio__themehead">${es ? 'O armá tu mezcla' : 'Or build your mix'}</h3>
        ${materialRow(es ? 'Marcos' : 'Frames', 'frame', FRAME_MATERIALS)}
        ${materialRow(es ? 'Paredes' : 'Walls', 'wall', WALL_MATERIALS)}
        ${materialRow(es ? 'Techo' : 'Ceiling', 'ceiling', CEILING_MATERIALS)}
        ${materialRow(es ? 'Piso' : 'Floor', 'floor', FLOOR_MATERIALS)}
        <p class="vg-studio__note" id="vg-theme-problem" role="status"></p>
        <div class="vg-studio__btnrow">
          <button type="button" class="vg-studio__btn ghost" id="vg-theme-draft">${es ? 'Guardar borrador' : 'Save draft'}</button>
          <button type="button" class="vg-studio__btn" id="vg-theme-submit">${es ? 'Enviar a revisión' : 'Send for review'}</button>
        </div>
        <button type="button" class="vg-studio__btn ghost" data-back-room>${es ? 'Volver a la sala' : 'Back to the room'}</button>
      </div>`);
    this.overlayEl.querySelector('[data-back-room]')!.addEventListener('click', () => this.closeOverlay());

    const problemEl = this.overlayEl.querySelector<HTMLElement>('#vg-theme-problem')!;
    const draftButton = this.overlayEl.querySelector<HTMLButtonElement>('#vg-theme-draft')!;
    const submitButton = this.overlayEl.querySelector<HTMLButtonElement>('#vg-theme-submit')!;
    const refreshCustom = () => {
      const problem = themeProblem(custom);
      problemEl.textContent = problem ? (es ? problem.es : problem.en) : '';
      problemEl.classList.toggle('err', Boolean(problem));
      draftButton.disabled = Boolean(problem);
      submitButton.disabled = Boolean(problem);
      this.previewTheme({ themeId: null, ...custom });
    };
    this.overlayEl.querySelectorAll('[data-part]').forEach((row) => {
      row.querySelectorAll('[data-material]').forEach((button) => {
        button.addEventListener('click', () => {
          const part = (row as HTMLElement).dataset.part as keyof typeof custom;
          custom = { ...custom, [part]: (button as HTMLElement).dataset.material! };
          row.querySelectorAll('[data-material]').forEach((other) =>
            other.classList.toggle('on', other === button));
          refreshCustom();
        });
      });
    });
    // Start from the draft preview when one exists, else the published room.
    if (this.state.room.themeDraft) refreshCustom();

    this.overlayEl.querySelectorAll('[data-theme]').forEach((button) => {
      button.addEventListener('click', async () => {
        const theme = ROOM_THEMES.find((item) => item.id === (button as HTMLElement).dataset.theme);
        if (!theme) return;
        this.previewTheme({ themeId: theme.id, ...theme.selection });
        try {
          const authoritative = await saveRoomThemeRemote({ mode: 'theme', themeId: theme.id });
          this.applyAuthoritativeState(authoritative);
          this.themePreview = null;
          this.toast(es
            ? `Tema «${theme.name.es}» aplicado. Ya se ve así para el visitante.`
            : `Theme “${theme.name.en}” applied. Visitors already see it.`);
          this.openTheme();
        } catch (error) {
          this.revertThemePreview();
          this.toast(error instanceof StudioApiError ? error.message : (es ? 'No se pudo aplicar el tema.' : 'Could not apply the theme.'));
        }
      });
    });
    draftButton.addEventListener('click', async () => {
      try {
        const authoritative = await saveRoomThemeRemote({ mode: 'draft', selection: custom });
        this.applyAuthoritativeState(authoritative);
        this.toast(es ? 'Borrador guardado. El visitante sigue viendo la estética actual.' : 'Draft saved. Visitors keep seeing the current aesthetics.');
      } catch (error) {
        this.toast(error instanceof StudioApiError ? error.message : (es ? 'No se pudo guardar el borrador.' : 'Could not save the draft.'));
      }
    });
    submitButton.addEventListener('click', async () => {
      try {
        const authoritative = await saveRoomThemeRemote({ mode: 'submit', selection: custom });
        this.applyAuthoritativeState(authoritative);
        this.revertThemePreview();
        this.refreshStudioScene();
        this.confirmSent(
          es ? 'Estética en revisión' : 'Aesthetics in review',
          es
            ? 'Tu mezcla entró a revisión con el antes y el después. El visitante sigue viendo la estética actual hasta que la plataforma la apruebe.'
            : 'Your mix entered review with before and after. Visitors keep seeing the current aesthetics until the platform approves it.',
        );
      } catch (error) {
        this.toast(error instanceof StudioApiError ? error.message : (es ? 'No se pudo enviar a revisión.' : 'Could not send for review.'));
      }
    });
  }

  private openShare(): void {
    const es = language() === 'es';
    const slug = this.state.room.slug;
    const url = slug
      ? `https://nft.vanguardiart.com/room/${encodeURIComponent(slug)}`
      : 'https://nft.vanguardiart.com/';
    const text = es
      ? `Te invito a mi sala «${this.state.room.title}» en Vanguardiart, museo virtual 3D: ${url}`
      : `Visit my room “${this.state.room.title}” in Vanguardiart, a 3D virtual museum: ${url}`;
    this.openOverlay(`
      <div class="vg-studio__confirm" style="text-align:left">
        <div class="vg-studio__eyebrow">${es ? 'Compartir sala' : 'Share room'}</div>
        <h2>${es ? 'Tu sala, tu link' : 'Your room, your link'}</h2>
        <p class="vg-studio__sub">${es
          ? `Link directo a «${esc(this.state.room.title)}» de ${esc(this.state.room.artist)}.`
          : `Direct link to “${esc(this.state.room.title)}” by ${esc(this.state.room.artist)}.`}</p>
        <label class="vg-studio__label" for="vg-share-url">${es ? 'Link de la sala' : 'Room link'}</label>
        <input type="text" id="vg-share-url" readonly value="${url}">
        <div class="vg-studio__btnrow">
          <button type="button" class="vg-studio__btn" id="vg-copy-link">${es ? 'Copiar link' : 'Copy link'}</button>
          <button type="button" class="vg-studio__btn ghost" id="vg-native-share">${es ? 'Compartir…' : 'Share…'}</button>
        </div>
        <div class="vg-studio__btnrow">
          <a class="vg-studio__btn ghost" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(text)}">WhatsApp</a>
          <a class="vg-studio__btn ghost" target="_blank" rel="noopener" href="https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodeURIComponent(text)}">Telegram</a>
        </div>
        <p class="vg-studio__note">${es ? 'Para Instagram usá «Compartir…» en el teléfono o pegá el link en tu bio e historias.' : 'For Instagram, use “Share…” on your phone or paste the link in your bio and stories.'}</p>
        <button type="button" class="vg-studio__btn ghost" data-back-room>${es ? 'Volver a la sala' : 'Back to the room'}</button>
      </div>`);
    this.overlayEl.querySelector('[data-back-room]')!.addEventListener('click', () => this.closeOverlay());
    this.overlayEl.querySelector('#vg-copy-link')!.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(url);
      } catch {
        this.overlayEl.querySelector<HTMLInputElement>('#vg-share-url')!.select();
        document.execCommand('copy');
      }
      this.toast(es ? 'Link copiado.' : 'Link copied.');
    });
    this.overlayEl.querySelector('#vg-native-share')!.addEventListener('click', async () => {
      if (navigator.share) {
        try { await navigator.share({ title: this.state.room.title, text, url }); } catch { /* user cancelled */ }
      } else {
        this.toast(es ? 'Este navegador no tiene compartir nativo. Copiá el link.' : 'This browser has no native share. Copy the link.');
      }
    });
  }

  private openRoomEdit(): void {
    if (this.role !== 'artist') return;
    const es = language() === 'es';
    const room = this.state.room;
    this.formImg = room.photo || '';
    this.openOverlay(`
      <div class="vg-studio__cols">
        <div class="vg-studio__artcol">
          ${this.formImg
            ? `<img class="vg-studio__avatar" id="vg-room-photo" src="${esc(studioImageUrl(this.formImg))}" alt="">`
            : `<div class="vg-studio__plaque"><b>${es ? 'Sin foto' : 'No photo'}</b><span>${es ? 'La sala se muestra sin hueco ni placeholder' : 'The room shows no gap or placeholder'}</span></div>`}
          <div class="vg-studio__plaque"><b>${esc(room.artist)}</b><span>${es ? 'Sala' : 'Room'} ${esc(room.title)}</span></div>
          <span class="vg-studio__label" style="text-align:left">${es ? 'Foto (opcional)' : 'Photo (optional)'}</span>
          ${this.imagePickerHtml('vg-room-photo-file', 'user')}
        </div>
        <div class="vg-studio__formcol">
          <div class="vg-studio__eyebrow">${es ? 'Editar sala' : 'Edit room'}</div>
          <h2>${es ? 'Tu sala, tu cartel' : 'Your room, your sign'}</h2>
          <p class="vg-studio__sub">${es ? 'Título, foto y bio entran a revisión para cuidar la curaduría. La sala publicada sigue visible mientras tanto.' : 'Title, photo and bio enter review to protect curation. The published room stays visible meanwhile.'}</p>
          <label class="vg-studio__label" for="vg-r-title">${es ? 'Título de la muestra' : 'Exhibition title'}</label>
          <input type="text" id="vg-r-title" value="${esc(room.title)}">
          <label class="vg-studio__label" for="vg-r-bio">${es ? 'Bio breve' : 'Short bio'}</label>
          <textarea id="vg-r-bio">${esc(room.bio)}</textarea>
          <button type="button" class="vg-studio__btn" id="vg-send-room">${es ? 'Enviar a revisión' : 'Send for review'}</button>
          <button type="button" class="vg-studio__btn ghost" data-back-room>${es ? 'Volver a la sala' : 'Back to the room'}</button>
        </div>
      </div>`);
    this.overlayEl.querySelector('[data-back-room]')!.addEventListener('click', () => this.closeOverlay());
    this.bindImageInput('vg-room-photo-file', (dataUrl) => {
      this.formImg = dataUrl;
      const photo = this.overlayEl.querySelector<HTMLImageElement>('#vg-room-photo');
      if (photo) photo.src = dataUrl;
    });
    this.overlayEl.querySelector('#vg-send-room')!.addEventListener('click', () => {
      const payload = {
        title: this.overlayEl.querySelector<HTMLInputElement>('#vg-r-title')!.value.trim(),
        bio: this.overlayEl.querySelector<HTMLTextAreaElement>('#vg-r-bio')!.value.trim(),
        photo: this.formImg,
      };
      if (!payload.title) return this.toast(es ? 'La sala necesita un título.' : 'The room needs a title.');
      this.state.requests = this.state.requests.filter(
        (request) => !(request.type === 'room-edit' && request.status === 'review' && !request.payload?.themeFrame),
      );
      this.state.requests.unshift({ id: `req-${Date.now()}`, type: 'room-edit', artworkId: null, status: 'review', at: Date.now(), note: '', payload });
      this.save();
      this.refreshStudioScene();
      this.confirmSent(
        es ? 'Cambios de sala en revisión' : 'Room changes in review',
        es ? 'El cartel actual de tu sala sigue visible. Título, foto y bio nuevos se aplican cuando la plataforma los apruebe.'
           : 'Your current room sign stays visible. The new title, photo and bio apply once the platform approves them.',
      );
    });
  }

  /* ---------- Works wall, requests and platform review ---------- */

  private requestTitle(request: StudioRequest): string {
    const es = language() === 'es';
    if (request.type === 'room-edit' && request.payload?.themeFrame) {
      return es ? 'Estética de la sala' : 'Room aesthetics';
    }
    if (request.type === 'room-edit') return es ? 'Cambios en la sala' : 'Room changes';
    const artwork = request.artworkId ? this.artwork(request.artworkId) : undefined;
    const prefix = request.type === 'artwork-new' ? (es ? 'Nueva obra: ' : 'New artwork: ') : (es ? 'Cambio en: ' : 'Change in: ');
    return prefix + (artwork?.title ?? (es ? 'obra' : 'artwork'));
  }

  private requestImage(request: StudioRequest): string {
    if (request.type === 'room-edit') return studioImageUrl(request.payload?.photo || this.state.room.photo);
    if (request.payload?.img) return studioImageUrl(request.payload.img);
    const artwork = request.artworkId ? this.artwork(request.artworkId) : undefined;
    return artwork ? studioImageUrl(artwork.img) : '';
  }

  private statusPill(status: StudioRequest['status']): string {
    const es = language() === 'es';
    const map = {
      review: ['rev', es ? 'En revisión' : 'In review'],
      approved: ['ok', es ? 'Aprobada' : 'Approved'],
      rejected: ['rej', es ? 'Rechazada' : 'Rejected'],
      changes: ['draft', es ? 'Cambios pedidos' : 'Changes requested'],
    } as const;
    const [cls, label] = map[status];
    return `<span class="vg-studio__pill ${cls}">${label}</span>`;
  }

  private renderWorks(): void {
    const es = language() === 'es';
    this.sheetEl.innerHTML = `
      <div class="vg-studio__eyebrow">${es ? 'Obras de la sala' : 'Room artworks'}</div>
      <h2>${es ? 'Pared de galería' : 'Gallery wall'}</h2>
      <p class="vg-studio__sub">${es ? 'Todas tus obras con su estado. Tocá una para abrirla sin salir de la sala.' : 'All your artworks with their status. Tap one to open it without leaving the room.'}</p>
      <div class="vg-studio__grid">
        ${this.state.artworks.map((artwork) => `
          <button type="button" class="vg-studio__gcard" data-goto="${esc(artwork.id)}">
            ${this.frameHtml(artwork)}
            <b>${esc(artwork.title)}</b>
            <span>${esc(artwork.technique || (es ? 'Sin técnica' : 'No technique'))}${artwork.price ? ` · ${esc(artwork.price)}` : ''}</span>
          </button>`).join('')}
        ${this.role === 'artist' ? `
          <button type="button" class="vg-studio__gcard" data-add>
            <div class="vg-studio__frame"><div class="vg-studio__emptyframe"><div class="vg-studio__plus">+</div><span>${es ? 'Agregar obra' : 'Add artwork'}</span></div></div>
            <b>${es ? 'Marco libre' : 'Free frame'}</b><span>${es ? 'Nueva obra' : 'New artwork'}</span>
          </button>` : ''}
      </div>
      ${this.role === 'artist' ? `<button type="button" class="vg-studio__btn ghost" data-edit-room>${es ? 'Editar sala: título, foto y bio' : 'Edit room: title, photo and bio'}</button>
      <button type="button" class="vg-studio__btn ghost" data-theme-room>${es ? 'Estética de la sala: marcos, piso, paredes y techo' : 'Room aesthetics: frames, floor, walls and ceiling'}</button>` : ''}`;
    this.sheetEl.classList.remove('hidden');
    this.sheetEl.querySelectorAll('[data-goto]').forEach((element) => {
      element.addEventListener('click', () => this.openArtwork((element as HTMLElement).dataset.goto!));
    });
    this.sheetEl.querySelector('[data-add]')?.addEventListener('click', () => this.openCreate());
    this.sheetEl.querySelector('[data-edit-room]')?.addEventListener('click', () => this.openRoomEdit());
    this.sheetEl.querySelector('[data-theme-room]')?.addEventListener('click', () => this.openTheme());
  }

  private renderRequests(): void {
    const es = language() === 'es';
    if (this.role === 'platform') {
      const queue = this.state.requests.filter((request) => request.status === 'review');
      this.sheetEl.innerHTML = `
        <div class="vg-studio__eyebrow">${es ? 'Vista plataforma · revisión de obras' : 'Platform view · artwork review'}</div>
        <h2>${es ? 'Cola de aprobación' : 'Approval queue'}</h2>
        <p class="vg-studio__sub">${queue.length
          ? (es ? `${queue.length} solicitud(es) esperando. Cada obra se revisa colgada en contexto de sala, no en una tabla.` : `${queue.length} request(s) waiting. Each artwork is reviewed hanging in room context, not in a table.`)
          : (es ? 'No hay solicitudes en revisión. Cuando un artista envíe una obra o un cambio, va a aparecer acá para aprobarlo.' : 'No requests in review. When an artist submits an artwork or a change, it will appear here for approval.')}</p>
        ${queue.map((request) => `
          <button type="button" class="vg-studio__req" data-review="${esc(request.id)}">
            <img src="${esc(this.requestImage(request))}" alt="">
            <span class="vg-studio__grow"><b>${esc(this.requestTitle(request))}</b>
            <span>${esc(this.state.room.artist)} · ${es ? 'sala' : 'room'} ${esc(this.state.room.title)} · ${new Date(request.at).toLocaleString(es ? 'es-AR' : 'en-US')}</span></span>
            ${this.statusPill(request.status)}
          </button>`).join('')}
        <p class="vg-studio__note">${es ? 'Aprobar publica la obra en la sala y habilita su NFT. Pedir cambios o rechazar devuelve la obra al artista con tu nota.' : 'Approving publishes the artwork in the room and unlocks its NFT. Requesting changes or rejecting returns it to the artist with your note.'}</p>`;
      this.sheetEl.querySelectorAll('[data-review]').forEach((element) => {
        element.addEventListener('click', () => this.openReview((element as HTMLElement).dataset.review!));
      });
    } else {
      // Mark decisions as seen, but only persist when something
      // actually changed — rendering must never trigger a save loop
      // with the authoritative-state refresh.
      let seenChanged = false;
      this.state.requests.forEach((request) => {
        if (request.status !== 'review' && !request.seen) {
          request.seen = true;
          seenChanged = true;
        }
      });
      if (seenChanged) this.save();
      const drafts = this.state.artworks.filter((artwork) => artwork.status === 'draft');
      this.sheetEl.innerHTML = `
        <div class="vg-studio__eyebrow">${es ? 'Solicitudes' : 'Requests'}</div>
        <h2>${es ? 'Estado de tus obras' : 'Your artwork status'}</h2>
        <p class="vg-studio__sub">${es ? 'Borradores, obras en revisión y decisiones de la plataforma, sin salir de tu sala.' : 'Drafts, artworks in review and platform decisions, without leaving your room.'}</p>
        ${drafts.map((artwork) => `
          <button type="button" class="vg-studio__req" data-goto="${esc(artwork.id)}">
            <img src="${esc(studioImageUrl(artwork.img))}" alt="">
            <span class="vg-studio__grow"><b>${esc(artwork.title)}</b>
            <span>${es ? 'Borrador sin enviar. Tocá para completarlo y enviarlo a revisión.' : 'Unsent draft. Tap to complete it and send it for review.'}</span></span>
            <span class="vg-studio__pill draft">${es ? 'Borrador' : 'Draft'}</span>
          </button>`).join('')}
        ${this.state.requests.map((request) => `
          <button type="button" class="vg-studio__req" data-goto="${esc(request.artworkId ?? '')}">
            <img src="${esc(this.requestImage(request))}" alt="">
            <span class="vg-studio__grow"><b>${esc(this.requestTitle(request))}</b>
            <span>${new Date(request.at).toLocaleString(es ? 'es-AR' : 'en-US')}${request.note ? ` · ${es ? 'Nota' : 'Note'}: ${esc(request.note)}` : ''}</span></span>
            ${this.statusPill(request.status)}
          </button>`).join('')}
        ${!this.state.requests.length && !drafts.length ? `<p class="vg-studio__note">${es ? 'Todavía no hay solicitudes. Agregá una obra desde un marco libre.' : 'No requests yet. Add an artwork from a free frame.'}</p>` : ''}`;
      this.sheetEl.querySelectorAll('[data-goto]').forEach((element) => {
        element.addEventListener('click', () => {
          const id = (element as HTMLElement).dataset.goto;
          if (id) this.openArtwork(id);
          else this.openRoomEdit();
        });
      });
    }
    this.sheetEl.classList.remove('hidden');
    this.renderChrome();
  }

  private openReview(requestId: string): void {
    const request = this.state.requests.find((item) => item.id === requestId);
    if (!request) return;
    const es = language() === 'es';
    const artwork = request.artworkId ? this.artwork(request.artworkId) : undefined;
    const isRoom = request.type === 'room-edit';
    const isTheme = Boolean(isRoom && request.payload?.themeFrame);
    const themeAfter = isTheme ? {
      frame: request.payload!.themeFrame!, wall: request.payload!.themeWall ?? 'graphite',
      ceiling: request.payload!.themeCeiling ?? 'dark', floor: request.payload!.themeFloor ?? 'dark-wood',
    } : null;
    const themeBefore = isTheme ? {
      frame: request.payload!.themeBeforeFrame ?? 'gold', wall: request.payload!.themeBeforeWall ?? 'graphite',
      ceiling: request.payload!.themeBeforeCeiling ?? 'dark', floor: request.payload!.themeBeforeFloor ?? 'dark-wood',
    } : null;
    const themeNames = (selection: typeof themeAfter) => selection ? [
      frameMaterial(selection.frame).name, wallMaterial(selection.wall).name,
      ceilingMaterial(selection.ceiling).name, floorMaterial(selection.floor).name,
    ].map((name) => es ? name.es : name.en).join(' · ') : '';
    const data = request.payload ?? (artwork
      ? { title: artwork.title, technique: artwork.technique, year: artwork.year, desc: artwork.desc, price: artwork.price, img: artwork.img, nftIntent: artwork.nftIntent }
      : null);
    this.openOverlay(`
      <div class="vg-studio__cols">
        <div class="vg-studio__artcol">
          ${isTheme
            ? `<div class="vg-studio__frame vg-studio__themeframe">${this.themeSwatch(themeAfter!)}
                <span class="vg-studio__chip rev">${es ? 'En revisión' : 'In review'}</span></div>`
            : `<div class="vg-studio__frame"><img src="${esc(this.requestImage(request))}" alt="">
                <span class="vg-studio__chip rev">${es ? 'En revisión' : 'In review'}</span></div>`}
          <div class="vg-studio__plaque"><b>${esc(isRoom ? request.payload?.title : data?.title)}</b>
          <span>${isTheme ? (es ? 'Así quedaría la sala' : 'How the room would look') : (es ? 'Así se vería colgada en la sala' : 'How it would hang in the room')}</span></div>
          ${artwork ? `<button type="button" class="vg-studio__btn ghost" id="vg-focus-room">${es ? 'Ver en la sala 3D' : 'View in the 3D room'}</button>` : ''}
        </div>
        <div class="vg-studio__formcol">
          <div class="vg-studio__eyebrow">${es ? 'Vista plataforma' : 'Platform view'} · ${isRoom ? (es ? 'cambios de sala' : 'room changes') : request.type === 'artwork-new' ? (es ? 'nueva obra' : 'new artwork') : (es ? 'cambio de ficha' : 'record change')}</div>
          <h2>${esc(this.requestTitle(request))}</h2>
          <p class="vg-studio__sub">${esc(this.state.room.artist)} · ${es ? 'sala' : 'room'} ${esc(this.state.room.title)}${isRoom ? '' : ` · ${esc(data?.technique ?? '')} ${esc(data?.year ?? '')} ${data?.price ? `· ${esc(data.price)}` : ''} · NFT: ${data?.nftIntent === 'certificate' ? (es ? 'certificado solicitado' : 'certificate requested') : data?.nftIntent === 'license' ? (es ? 'licencia solicitada' : 'licence requested') : (es ? 'sin NFT' : 'no NFT')}`}</p>
          ${!isRoom && data?.desc ? `<p class="vg-studio__sub" style="margin-top:8px">${esc(data.desc)}</p>` : ''}
          ${isRoom && !isTheme ? `<p class="vg-studio__sub" style="margin-top:8px">${esc(request.payload?.bio)}</p>` : ''}
          ${isTheme ? `
            <div class="vg-studio__beforeafter">
              <div>${this.themeSwatch(themeBefore!)}<b>${es ? 'Antes' : 'Before'}</b><span>${esc(themeNames(themeBefore))}</span></div>
              <div>${this.themeSwatch(themeAfter!)}<b>${es ? 'Después' : 'After'}</b><span>${esc(themeNames(themeAfter))}</span></div>
            </div>
            <button type="button" class="vg-studio__btn ghost" id="vg-preview-theme">${es ? 'Ver la propuesta en la sala' : 'Preview the proposal in the room'}</button>` : ''}
          <label class="vg-studio__label" for="vg-review-note">${es ? 'Nota para el artista (si pedís cambios o rechazás)' : 'Note for the artist (when requesting changes or rejecting)'}</label>
          <textarea id="vg-review-note" placeholder="${es ? 'Ej.: la foto está oscura, ¿podés subir una con más luz?' : 'E.g. the photo is dark, could you upload a brighter one?'}"></textarea>
          <button type="button" class="vg-studio__btn" id="vg-approve">${isTheme ? (es ? 'Aprobar y publicar estética' : 'Approve and publish aesthetics') : isRoom ? (es ? 'Aprobar cambios de sala' : 'Approve room changes') : (es ? 'Aprobar y colgar' : 'Approve and hang')}</button>
          <div class="vg-studio__btnrow">
            <button type="button" class="vg-studio__btn ghost" id="vg-changes">${es ? 'Pedir cambios' : 'Request changes'}</button>
            <button type="button" class="vg-studio__btn danger" id="vg-reject">${es ? 'Rechazar' : 'Reject'}</button>
          </div>
          <button type="button" class="vg-studio__btn ghost" data-back-queue>${es ? 'Volver a la cola' : 'Back to the queue'}</button>
        </div>
      </div>`);
    this.overlayEl.querySelector('[data-back-queue]')!.addEventListener('click', () => this.closeOverlay());
    this.overlayEl.querySelector('#vg-preview-theme')?.addEventListener('click', () => {
      if (themeAfter) this.previewTheme({ themeId: null, ...themeAfter });
      this.toast(es ? 'Propuesta aplicada solo en tu vista. Cerrá el popup para volver a la estética vigente.' : 'Proposal applied only in your view. Close the popup to return to the current aesthetics.');
    });
    this.overlayEl.querySelector('#vg-focus-room')?.addEventListener('click', () => {
      if (!artwork) return;
      this.closeOverlay();
      this.setView('room');
      this.focusArtwork(artwork.id);
      this.toast(es ? 'La obra en contexto de sala. Volvé a Solicitudes para decidir.' : 'The artwork in room context. Return to Requests to decide.');
    });
    const decide = (status: StudioRequest['status']) => {
      request.status = status;
      request.note = this.overlayEl.querySelector<HTMLTextAreaElement>('#vg-review-note')!.value.trim();
      request.seen = false;
      if (status === 'approved') {
        if (isRoom && request.payload) {
          this.state.room.title = request.payload.title;
          this.state.room.bio = request.payload.bio;
          if (request.payload.photo) this.state.room.photo = request.payload.photo;
        } else if (artwork) {
          if (request.payload) Object.assign(artwork, request.payload);
          artwork.status = 'published';
          artwork.note = '';
        }
        this.save();
        // Rebuild the real museum with the newly published catalog,
        // once the approval is persisted on the server.
        void this.reloadReopening({
          view: 'requests',
          toast: es
            ? 'Aprobado. Ya está colgado en la sala real y el NFT quedó habilitado para el artista.'
            : 'Approved. It now hangs in the real room and the NFT is unlocked for the artist.',
        });
        return;
      }
      if (artwork && request.type === 'artwork-new') {
        artwork.status = status === 'rejected' ? 'rejected' : 'draft';
        artwork.note = request.note;
      } else if (artwork) {
        artwork.note = request.note;
      }
      this.save();
      this.closeOverlay();
      this.refreshStudioScene();
      this.setView('requests');
      this.toast(status === 'changes'
        ? (es ? 'Cambios pedidos. La obra volvió al artista con tu nota.' : 'Changes requested. The artwork went back to the artist with your note.')
        : (es ? 'Solicitud rechazada con nota para el artista.' : 'Request rejected with a note for the artist.'));
    };
    this.overlayEl.querySelector('#vg-approve')!.addEventListener('click', () => decide('approved'));
    this.overlayEl.querySelector('#vg-changes')!.addEventListener('click', () => {
      if (!this.overlayEl.querySelector<HTMLTextAreaElement>('#vg-review-note')!.value.trim()) {
        return this.toast(es ? 'Escribí una nota para pedir cambios.' : 'Write a note when requesting changes.');
      }
      decide('changes');
    });
    this.overlayEl.querySelector('#vg-reject')!.addEventListener('click', () => {
      if (!this.overlayEl.querySelector<HTMLTextAreaElement>('#vg-review-note')!.value.trim()) {
        return this.toast(es ? 'Escribí el motivo del rechazo.' : 'Write the rejection reason.');
      }
      decide('rejected');
    });
  }

  /* ---------- NFT popup: contract, acceptance, real testnet mint ---------- */

  private async loadEthers(): Promise<any> {
    const win = window as any;
    if (win.ethers) return win.ethers;
    await new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://cdn.jsdelivr.net/npm/ethers@6.13.4/dist/ethers.umd.min.js';
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('ethers load failed'));
      document.head.append(script);
    });
    return win.ethers;
  }

  private openNft(artwork: StudioArtwork): void {
    const es = language() === 'es';
    if (artwork.status !== 'published') {
      this.toast(es ? 'El NFT se habilita cuando la obra esté aprobada.' : 'The NFT unlocks once the artwork is approved.');
      return;
    }
    this.nftCtx = {
      artwork,
      contractText: '',
      contractHash: '',
      minted: artwork.nft ? { real: Boolean(artwork.nft.tx), tx: artwork.nft.tx, chain: artwork.nft.chain } : null,
      listing: null,
    };
    const model = artwork.nftIntent === 'license' ? 'license' : 'certificate';
    this.openOverlay(`
      <div class="vg-studio__cols">
        <div class="vg-studio__artcol">
          ${this.frameHtml(artwork)}
          <div class="vg-studio__plaque"><b>${esc(artwork.title)}</b><span>${es ? 'Sala' : 'Room'} ${esc(this.state.room.title)}</span></div>
          <div class="vg-studio__splitbar">
            <i style="width:93%;background:#4a4368"></i><i style="width:6%;background:var(--gold)"></i><i style="width:1%;background:var(--mint)"></i>
          </div>
          <div class="vg-studio__legend">
            <span><span class="vg-studio__dot" style="background:#4a4368"></span>${es ? 'Vendedor' : 'Seller'} 93%</span>
            <span><span class="vg-studio__dot" style="background:var(--gold)"></span>${es ? 'Artista' : 'Artist'} 6%</span>
            <span><span class="vg-studio__dot" style="background:var(--mint)"></span>${es ? 'Plataforma' : 'Platform'} 1%</span>
          </div>
          <p class="vg-studio__note">${es ? 'Factory verificada en Avalanche Fuji y Base Sepolia. Mint real en testnet con tu wallet; sin wallet, demo local marcada.' : 'Factory verified on Avalanche Fuji and Base Sepolia. Real testnet mint with your wallet; without a wallet, a clearly marked local demo.'}</p>
        </div>
        <div class="vg-studio__formcol">
          <div class="vg-studio__eyebrow">${es ? 'NFT de la obra · testnet' : 'Artwork NFT · testnet'}</div>
          <h2>${artwork.nft ? (es ? 'Tu NFT ya existe' : 'Your NFT already exists') : (es ? 'Crear el NFT' : 'Create the NFT')}</h2>
          <p class="vg-studio__sub">${es ? 'Obra aprobada, lista para mintear. Vos firmás desde tu wallet: la plataforma no custodia fondos ni llaves.' : 'Approved artwork, ready to mint. You sign from your wallet: the platform never custodies funds or keys.'}</p>
          <label class="vg-studio__label" for="vg-n-model">${es ? 'Modelo' : 'Model'}</label>
          <select id="vg-n-model">
            <option value="certificate" ${model === 'certificate' ? 'selected' : ''}>${es ? 'Certificado de obra física' : 'Physical artwork certificate'}</option>
            <option value="license" ${model === 'license' ? 'selected' : ''}>${es ? 'Licencia de obra digital' : 'Digital artwork licence'}</option>
            <option value="deferred">${es ? 'Mint diferido' : 'Deferred mint'}</option>
          </select>
          <div class="vg-studio__frow">
            <div><label class="vg-studio__label" for="vg-n-price">${es ? 'Precio testnet' : 'Testnet price'}</label>
            <input type="number" id="vg-n-price" step="0.001" value="0.25"></div>
            <div><label class="vg-studio__label" for="vg-n-chain">${es ? 'Red testnet' : 'Testnet network'}</label>
            <select id="vg-n-chain">
              <option value="avalancheFuji" selected>Avalanche Fuji (43113)</option>
              <option value="baseSepolia">Base Sepolia (84532)</option>
            </select></div>
          </div>
          <button type="button" class="vg-studio__btn ghost" id="vg-n-gen">1 · ${es ? 'Generar contrato + hash' : 'Generate contract + hash'}</button>
          <pre id="vg-n-contract" class="hidden"></pre>
          <div class="vg-studio__status hidden" id="vg-n-hash"></div>
          <label class="vg-studio__check"><input type="checkbox" id="vg-n-accept">
            <span>${es
              ? 'Acepto los términos. Sin aceptación registrada no hay mint. ERC-2981 señala regalías (6% artista, 1% plataforma) pero no las impone fuera de canales que las respetan. Transferir el token no transfiere obra física ni copyright salvo pacto expreso.'
              : 'I accept the terms. No recorded acceptance, no mint. ERC-2981 signals royalties (6% artist, 1% platform) but does not impose them outside channels that respect them. Transferring the token transfers neither the physical artwork nor copyright unless expressly agreed.'}</span></label>
          <button type="button" class="vg-studio__btn ghost" id="vg-n-sign" disabled>2 · ${es ? 'Registrar aceptación' : 'Record acceptance'}</button>
          <div class="vg-studio__status" id="vg-n-wallet">${es ? 'Wallet sin conectar. Para mint real necesitás una wallet con fondos testnet.' : 'Wallet not connected. A real mint needs a wallet with testnet funds.'}</div>
          <div class="vg-studio__btnrow">
            <button type="button" class="vg-studio__btn ghost" id="vg-n-connect">${es ? 'Conectar wallet' : 'Connect wallet'}</button>
            <button type="button" class="vg-studio__btn ghost" id="vg-n-switch">${es ? 'Cambiar red' : 'Switch network'}</button>
          </div>
          <button type="button" class="vg-studio__btn gold" id="vg-n-mint">3 · ${es ? 'Mintear en testnet' : 'Mint on testnet'}</button>
          <div class="vg-studio__status" id="vg-n-mint-out">${artwork.nft
            ? `NFT ${es ? 'ya creado en' : 'already created on'} ${artwork.nft.chain === 'baseSepolia' ? 'Base Sepolia' : 'Avalanche Fuji'}${artwork.nft.tx
              ? ` · <a href="${CHAINS[artwork.nft.chain as ChainKey].explorer}/tx/${artwork.nft.tx}" target="_blank" rel="noopener" style="color:var(--mint)">${es ? 'ver transacción' : 'view transaction'}</a>`
              : ` (${es ? 'demo local' : 'local demo'})`}.`
            : (es ? 'Sin mint todavía.' : 'No mint yet.')}</div>
          <label class="vg-studio__label" for="vg-n-sale">${es ? 'Precio de reventa (testnet)' : 'Resale price (testnet)'}</label>
          <input type="number" id="vg-n-sale" step="0.001" value="0.25">
          <div class="vg-studio__btnrow">
            <button type="button" class="vg-studio__btn ghost" id="vg-n-list">${es ? 'Crear listing' : 'Create listing'}</button>
            <button type="button" class="vg-studio__btn ghost" id="vg-n-buy" disabled>${es ? 'Comprar (demo de split)' : 'Buy (split demo)'}</button>
          </div>
          <div class="vg-studio__status" id="vg-n-ledger">${es ? 'El split 93/6/1 se muestra acá al simular la compra. En marketplaces externos puede sumarse su comisión.' : 'The 93/6/1 split shows here when simulating the purchase. External marketplaces may add their fee.'}</div>
          <button type="button" class="vg-studio__btn ghost" data-back-room>${es ? 'Volver a la sala' : 'Back to the room'}</button>
        </div>
      </div>`);
    this.overlayEl.querySelector('[data-back-room]')!.addEventListener('click', () => this.closeOverlay());
    const el = <T extends HTMLElement>(id: string) => this.overlayEl.querySelector<T>(`#${id}`)!;
    const accepted = () => {
      if (!this.nftCtx?.contractHash) return false;
      if (this.acceptedHashes.has(this.nftCtx.contractHash)) return true;
      try {
        return (JSON.parse(localStorage.getItem('vg-studio-acceptances') ?? '[]') as { hash: string }[])
          .some((entry) => entry.hash === this.nftCtx?.contractHash);
      } catch {
        return false;
      }
    };
    el('vg-n-gen').addEventListener('click', async () => {
      if (!this.nftCtx) return;
      const chosen = el<HTMLSelectElement>('vg-n-model').value;
      this.nftCtx.contractText = es
        ? `VANGUARDIART — CONTRATO DE PREVIEW TESTNET (plantilla v1.0-testnet, pendiente validación legal)\n\nArtista: ${this.state.room.artist}\nWallet artista: ${this.account ?? '(sin conectar)'}\nObra: ${artwork.title}\nDatos: ${artwork.technique} · ${artwork.year}\nSala: ${this.state.room.title}\nModelo: ${chosen === 'certificate' ? 'Certificado de obra física' : chosen === 'license' ? 'Licencia de obra digital' : 'Mint diferido'}\nPrecio testnet: ${el<HTMLInputElement>('vg-n-price').value}\nIncluye obra física: ${chosen === 'certificate' ? 'Sí, con entrega documentada' : 'No'}\nTransfiere copyright: No\nRegalías reventa: 6% artista + 1% Vanguardiart (700 bps al splitter, pesos 6:1; split de venta 93/6/1).\nERC-2981 señala regalías, no las impone fuera de canales que las respetan.\nFecha: ${new Date().toISOString()}`
        : `VANGUARDIART — TESTNET PREVIEW CONTRACT (template v1.0-testnet, pending legal validation)\n\nArtist: ${this.state.room.artist}\nArtist wallet: ${this.account ?? '(not connected)'}\nArtwork: ${artwork.title}\nData: ${artwork.technique} · ${artwork.year}\nRoom: ${this.state.room.title}\nModel: ${chosen === 'certificate' ? 'Physical artwork certificate' : chosen === 'license' ? 'Digital artwork licence' : 'Deferred mint'}\nTestnet price: ${el<HTMLInputElement>('vg-n-price').value}\nIncludes physical artwork: ${chosen === 'certificate' ? 'Yes, with documented delivery' : 'No'}\nTransfers copyright: No\nResale royalties: 6% artist + 1% Vanguardiart (700 bps to the splitter, 6:1 weights; 93/6/1 sale split).\nERC-2981 signals royalties, it does not impose them outside channels that respect them.\nDate: ${new Date().toISOString()}`;
      this.nftCtx.contractHash = await sha256(this.nftCtx.contractText);
      const pre = el('vg-n-contract');
      pre.textContent = this.nftCtx.contractText;
      pre.classList.remove('hidden');
      const hashBox = el('vg-n-hash');
      hashBox.innerHTML = `Hash SHA-256: <b>${this.nftCtx.contractHash}</b> · <a href="#" id="vg-n-download" style="color:var(--mint)">${es ? 'descargar contrato' : 'download contract'}</a>`;
      hashBox.classList.remove('hidden');
      hashBox.querySelector('#vg-n-download')!.addEventListener('click', (event) => {
        event.preventDefault();
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([`${this.nftCtx!.contractText}\n\nHash: ${this.nftCtx!.contractHash}`], { type: 'text/plain' }));
        link.download = 'vanguardiart-contrato-preview.txt';
        link.click();
      });
      el<HTMLButtonElement>('vg-n-sign').disabled = !el<HTMLInputElement>('vg-n-accept').checked;
    });
    el<HTMLInputElement>('vg-n-accept').addEventListener('change', () => {
      el<HTMLButtonElement>('vg-n-sign').disabled = !(el<HTMLInputElement>('vg-n-accept').checked && this.nftCtx?.contractHash);
    });
    el('vg-n-sign').addEventListener('click', async () => {
      if (!this.nftCtx?.contractHash) return this.toast(es ? 'Generá el contrato primero.' : 'Generate the contract first.');
      let signature: string | null = null;
      const ethereum = (window as any).ethereum;
      if (this.account && ethereum) {
        try {
          signature = await ethereum.request({
            method: 'personal_sign',
            params: [`Acepto contrato Vanguardiart preview v1.0-testnet hash ${this.nftCtx.contractHash}`, this.account],
          });
        } catch {
          return this.toast(es ? 'Firma rechazada en la wallet.' : 'Signature rejected in the wallet.');
        }
      }
      // The acceptance is recorded on the server first; the local copy
      // is only a cache for the mint gate. If the server refuses, the
      // acceptance does not count and minting stays blocked.
      try {
        await recordNftAcceptance({
          artworkId: artwork.id,
          model: el<HTMLSelectElement>('vg-n-model').value,
          contractHash: this.nftCtx.contractHash,
          contractText: this.nftCtx.contractText,
          wallet: this.account,
          signature,
        });
      } catch {
        return this.toast(es
          ? 'No se pudo registrar la aceptación en el servidor. Sin aceptación registrada no hay mint.'
          : 'Could not record the acceptance on the server. No recorded acceptance, no mint.');
      }
      this.acceptedHashes.add(this.nftCtx.contractHash);
      try {
        const entries = JSON.parse(localStorage.getItem('vg-studio-acceptances') ?? '[]');
        entries.push({ at: new Date().toISOString(), hash: this.nftCtx.contractHash, account: this.account, signature, artwork: artwork.id });
        localStorage.setItem('vg-studio-acceptances', JSON.stringify(entries));
      } catch {
        // Cache only: the server record above is what counts.
      }
      this.toast(signature
        ? (es ? 'Aceptación firmada con tu wallet y registrada.' : 'Acceptance signed with your wallet and recorded.')
        : (es ? 'Aceptación registrada.' : 'Acceptance recorded.'));
    });
    el('vg-n-connect').addEventListener('click', async () => {
      const ethereum = (window as any).ethereum;
      if (!ethereum) {
        el('vg-n-wallet').innerHTML = `<span class="err">${es ? 'No se detectó wallet en este navegador. El mint queda como demo local marcada.' : 'No wallet detected in this browser. The mint stays a marked local demo.'}</span>`;
        return;
      }
      try {
        const accounts = await ethereum.request({ method: 'eth_requestAccounts' });
        this.account = accounts[0];
        const chainId = parseInt(await ethereum.request({ method: 'eth_chainId' }), 16);
        const balance = await ethereum.request({ method: 'eth_getBalance', params: [this.account, 'latest'] });
        const chosen = CHAINS[el<HTMLSelectElement>('vg-n-chain').value as ChainKey];
        el('vg-n-wallet').innerHTML = `${es ? 'Conectada' : 'Connected'}: <b>${this.account}</b><br>Chain ID: ${chainId} ${chainId === chosen.id
          ? `<span class="ok">(${es ? 'red elegida' : 'chosen network'})</span>`
          : `<span class="warn">(${es ? 'distinta de la elegida: usá Cambiar red' : 'different from the chosen one: use Switch network'})</span>`}<br>${es ? 'Saldo testnet' : 'Testnet balance'}: ${(parseInt(balance, 16) / 1e18).toFixed(6)}`;
      } catch {
        el('vg-n-wallet').innerHTML = `<span class="err">${es ? 'Conexión rechazada.' : 'Connection rejected.'}</span>`;
      }
    });
    el('vg-n-switch').addEventListener('click', async () => {
      const ethereum = (window as any).ethereum;
      if (!ethereum) return this.toast(es ? 'Sin wallet detectada.' : 'No wallet detected.');
      const chain = CHAINS[el<HTMLSelectElement>('vg-n-chain').value as ChainKey];
      try {
        await ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: chain.hex }] });
      } catch (error: any) {
        if (error?.code === 4902) {
          await ethereum.request({
            method: 'wallet_addEthereumChain',
            params: [{ chainId: chain.hex, chainName: chain.name, rpcUrls: [chain.rpc], blockExplorerUrls: [chain.explorer], nativeCurrency: { name: chain.sym, symbol: chain.sym, decimals: 18 } }],
          });
        } else {
          return this.toast(es ? 'No se pudo cambiar de red.' : 'Could not switch network.');
        }
      }
      if (this.account) el<HTMLButtonElement>('vg-n-connect').click();
    });
    el('vg-n-mint').addEventListener('click', async () => {
      if (!this.nftCtx) return;
      const chosenModel = el<HTMLSelectElement>('vg-n-model').value;
      const out = el('vg-n-mint-out');
      if (chosenModel === 'deferred') {
        out.innerHTML = es ? '<b>Mint diferido:</b> queda registrado el estado, sin mintear ahora.' : '<b>Deferred mint:</b> the state is recorded, nothing is minted now.';
        return;
      }
      if (!this.nftCtx.contractHash || !accepted()) {
        out.innerHTML = `<span class="warn">${es ? 'Falta generar el contrato y registrar la aceptación. Sin aceptación no hay mint.' : 'Generate the contract and record acceptance first. No acceptance, no mint.'}</span>`;
        return;
      }
      const chainKey = el<HTMLSelectElement>('vg-n-chain').value as ChainKey;
      const artworkHash = await sha256(artwork.title + artwork.technique + artwork.year);
      const ethereum = (window as any).ethereum;
      if (this.account && ethereum) {
        try {
          out.textContent = es ? 'Enviando transacciones testnet reales. Confirmá en tu wallet.' : 'Sending real testnet transactions. Confirm in your wallet.';
          const ethers = await this.loadEthers();
          const provider = new ethers.BrowserProvider(ethereum);
          const signer = await provider.getSigner();
          const factory = new ethers.Contract(FACTORY, [
            'function deployCollection(string,string,address,uint256,uint256,uint96,string) returns (address,address)',
            'event CollectionCreated(address indexed artist,address indexed collection,address indexed splitter,address platform,uint96 royaltyBps,uint256 artistWeight,uint256 platformWeight)',
          ], signer);
          let collection = localStorage.getItem(`vg-studio-collection-${chainKey}`) ?? '';
          if (!collection) {
            const tx = await factory.deployCollection('Vanguardiart Preview', 'VGP', PLATFORM_RECIPIENT, 6, 1, 700, '');
            const receipt = await tx.wait();
            for (const log of receipt.logs) {
              try {
                const parsed = factory.interface.parseLog(log);
                if (parsed?.name === 'CollectionCreated') collection = parsed.args.collection;
              } catch { /* other contracts' logs */ }
            }
            localStorage.setItem(`vg-studio-collection-${chainKey}`, collection);
          }
          const collectionContract = new ethers.Contract(collection, ['function mint(address,string,bytes32,bytes32,string,uint8) returns (uint256)'], signer);
          const uri = 'data:application/json,' + encodeURIComponent(JSON.stringify({
            name: artwork.title,
            description: 'Vanguardiart testnet preview',
            attributes: [{ trait_type: 'model', value: chosenModel }, { trait_type: 'legalHash', value: this.nftCtx.contractHash }],
          }));
          const mintTx = await collectionContract.mint(this.account, uri, artworkHash, this.nftCtx.contractHash, 'v1.0-testnet', chosenModel === 'certificate' ? 0 : 1);
          const mintReceipt = await mintTx.wait();
          this.nftCtx.minted = { real: true, tx: mintReceipt.hash, chain: chainKey };
          artwork.nft = { model: chosenModel, chain: chainKey, tx: mintReceipt.hash, collection };
          artwork.nftIntent = chosenModel as NftIntent;
          this.save();
          out.innerHTML = `<span class="ok">${es ? 'Mint testnet REAL ✓' : 'REAL testnet mint ✓'}</span><br>${es ? 'Colección' : 'Collection'}: ${collection}<br>Tx: <a href="${CHAINS[chainKey].explorer}/tx/${mintReceipt.hash}" target="_blank" rel="noopener" style="color:var(--mint)">${mintReceipt.hash}</a>`;
        } catch (error: any) {
          out.innerHTML = `<span class="err">${es ? 'Mint testnet falló o fue rechazado: ' : 'Testnet mint failed or was rejected: '}${esc(error?.shortMessage ?? error?.message ?? error)}</span>`;
        }
      } else {
        this.nftCtx.minted = { real: false, chain: chainKey };
        artwork.nft = { model: chosenModel, chain: chainKey, tx: null, collection: null };
        artwork.nftIntent = chosenModel as NftIntent;
        this.save();
        out.innerHTML = `<span class="warn"><b>${es ? 'Mint DEMO LOCAL' : 'LOCAL DEMO mint'}</b> (${es ? 'no es una transacción, no hay token on-chain' : 'not a transaction, no on-chain token'}).</span><br>${es ? 'Red elegida' : 'Chosen network'}: ${CHAINS[chainKey].name}<br>${es ? 'Para mint real: conectá tu wallet testnet y repetí.' : 'For a real mint: connect your testnet wallet and retry.'}`;
      }
    });
    el('vg-n-list').addEventListener('click', () => {
      if (!this.nftCtx?.minted) {
        el('vg-n-ledger').innerHTML = `<span class="warn">${es ? 'Primero minteá (real o demo).' : 'Mint first (real or demo).'}</span>`;
        return;
      }
      this.nftCtx.listing = { price: parseFloat(el<HTMLInputElement>('vg-n-sale').value || '0') };
      el('vg-n-ledger').innerHTML = this.nftCtx.minted.real
        ? (es ? 'Listing preparado vía Seaport/Reservoir. La firma de la orden se completa con la colección real; esta preview no firma órdenes en tu nombre.' : 'Listing prepared via Seaport/Reservoir. Order signing completes with the real collection; this preview never signs orders in your name.')
        : `<span class="warn"><b>${es ? 'Listing DEMO LOCAL' : 'LOCAL DEMO listing'}</b></span> ${es ? 'sin orden on-chain.' : 'with no on-chain order.'}`;
      el<HTMLButtonElement>('vg-n-buy').disabled = false;
    });
    el('vg-n-buy').addEventListener('click', () => {
      if (!this.nftCtx?.listing) return;
      const price = this.nftCtx.listing.price;
      el('vg-n-ledger').innerHTML = `<b>${es ? 'Split de la venta' : 'Sale split'} (${price} testnet):</b><br>${es ? 'Vendedor' : 'Seller'} 93%: <b>${(price * 0.93).toFixed(6)}</b><br>${es ? 'Artista' : 'Artist'} 6%: <b>${(price * 0.06).toFixed(6)}</b><br>Vanguardiart 1%: <b>${(price * 0.01).toFixed(6)}</b><br><small>${this.nftCtx.minted?.real
        ? (es ? 'Al ejecutar la orden firmada, Seaport y el splitter liquidan on-chain.' : 'When the signed order executes, Seaport and the splitter settle on-chain.')
        : (es ? 'Compra demo local, sin movimiento de fondos.' : 'Local demo purchase, no funds move.')}</small>`;
      el<HTMLButtonElement>('vg-n-buy').disabled = true;
    });
  }
}
