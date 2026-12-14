/**
 * Naiam Art Museum — admin / artist module (preview prototype).
 *
 * What this is: a front-end prototype of the user module Ethan asked for.
 * An admin assigns one room per artist; each artist manages only the
 * paintings in their own room; visitors are read-only in the museum.
 *
 * What this is NOT: real authentication or multi-user storage. Demo data
 * lives in this browser's localStorage only. Production is designed
 * Cloudflare-native — Pages + Workers API + D1 + R2 + Cloudflare Access —
 * see docs/cloudflare-architecture.md and worker/src/index.ts.
 */
import { ARTIST_ROOMS } from '../data/artists';
import seedCatalog from '../data/artworks.json';

interface Artist {
  id: string;
  name: string;
  bio: string;
}

interface ArtworkRecord {
  id: string;
  artistId: string;
  title: string;
  year: string;
  image: string;
  width: number;
  height: number;
}

interface MuseumData {
  artists: Artist[];
  artworks: ArtworkRecord[];
}

type Session = { role: 'admin' } | { role: 'artist'; artistId: string };

const STORAGE_KEY = 'naiam-art-museum-admin-v1';
const base = import.meta.env.BASE_URL;

function seedData(): MuseumData {
  return {
    artists: ARTIST_ROOMS.map((artist) => ({ id: artist.id, name: artist.name.en, bio: artist.bio.en })),
    artworks: (seedCatalog as Array<Record<string, unknown>>).map((work) => ({
      id: String(work.id),
      artistId: String(work.artistId),
      title: String(work.titleEn ?? work.title),
      year: String(work.year ?? ''),
      image: base + String(work.image),
      width: Number(work.width),
      height: Number(work.height),
    })),
  };
}

function loadData(): MuseumData {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return JSON.parse(raw) as MuseumData;
  } catch {
    // Corrupt or unavailable storage: fall back to the seed.
  }
  return seedData();
}

let data = loadData();
let session: Session | null = null;
let editingId: string | null = null;

const root = document.querySelector<HTMLElement>('#admin-app')!;

function save(): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    alert('Could not save locally (storage full?). Large uploaded images are the usual cause in this demo.');
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function artistName(id: string): string {
  return data.artists.find((artist) => artist.id === id)?.name ?? id;
}

function visibleArtworks(): ArtworkRecord[] {
  const current = session;
  if (!current) return [];
  return current.role === 'admin' ? data.artworks : data.artworks.filter((work) => work.artistId === current.artistId);
}

function render(): void {
  root.replaceChildren();
  const header = el('header');
  const logo = el('img');
  logo.src = `${base}naiam-logo.png`;
  logo.alt = 'Naiam Studio';
  header.append(logo, el('h1', 'Naiam Art Museum — Artist Admin'));
  const nav = el('nav');
  const museumLink = el('a', 'Open the museum', 'button');
  museumLink.href = base;
  nav.append(museumLink);
  if (session) {
    const who = session.role === 'admin' ? 'Admin (demo)' : `${artistName(session.artistId)} (demo artist)`;
    nav.append(el('span', who, 'muted'));
    const logout = el('button', 'Log out');
    logout.addEventListener('click', () => {
      session = null;
      editingId = null;
      render();
    });
    nav.append(logout);
  }
  header.append(nav);

  const main = el('main');
  const banner = el('section', undefined, 'card banner');
  banner.append(
    el('strong', 'Demo prototype — not real accounts yet. '),
    el(
      'span',
      'Changes are saved only in this browser. Production runs on Cloudflare: Pages + Workers API + D1 (artists, rooms, artworks) + R2 (painting uploads) + Cloudflare Access login, where an admin assigns each artist a room and artists edit only their own room.',
    ),
  );
  main.append(banner);

  if (!session) main.append(loginCard());
  else {
    if (session.role === 'admin') main.append(artistsCard());
    main.append(artworkFormCard(), artworksCard(), dataCard());
  }

  const footer = el('p', undefined, 'muted small');
  footer.innerHTML =
    'Preview by <a href="https://naiamstudio.com" target="_blank" rel="noopener">Naiam Studio</a> · naiamstudio.com · Built on <a href="https://github.com/zDarius21/OpenMuseum" target="_blank" rel="noopener">OpenMuseum by zDarius21</a> (MIT).';
  main.append(footer);

  root.append(header, main);
}

function loginCard(): HTMLElement {
  const card = el('section', undefined, 'card');
  card.append(el('h2', 'Sign in (demo)'));
  card.append(el('p', 'Pick a role to try the module. In production this is Cloudflare Access (email / Google login) mapped to a role in D1.', 'muted'));

  const grid = el('div', undefined, 'grid');
  const roleLabel = el('label', 'Role');
  const role = el('select');
  role.append(new Option('Admin — assigns rooms, manages everything', 'admin'), new Option('Artist — manages only my room', 'artist'));
  roleLabel.append(role);

  const artistLabel = el('label', 'Artist');
  const artist = el('select');
  for (const entry of data.artists) artist.append(new Option(entry.name, entry.id));
  artistLabel.append(artist);
  artistLabel.hidden = true;
  role.addEventListener('change', () => {
    artistLabel.hidden = role.value !== 'artist';
  });
  grid.append(roleLabel, artistLabel);

  const enter = el('button', 'Enter demo', 'primary');
  enter.addEventListener('click', () => {
    session = role.value === 'admin' ? { role: 'admin' } : { role: 'artist', artistId: artist.value };
    render();
  });
  const row = el('div', undefined, 'row');
  row.append(enter);
  card.append(grid, row);
  return card;
}

function artistsCard(): HTMLElement {
  const card = el('section', undefined, 'card');
  card.append(el('h2', 'Artists & rooms'));
  card.append(el('p', 'One room per artist. Adding an artist here creates their room in the museum.', 'muted'));
  const list = el('div', undefined, 'grid');
  for (const artist of data.artists) {
    const count = data.artworks.filter((work) => work.artistId === artist.id).length;
    const box = el('div', undefined, 'card');
    box.append(el('strong', artist.name), el('p', artist.bio, 'muted small'), el('p', `${count} painting${count === 1 ? '' : 's'} in this room`, 'small'));
    list.append(box);
  }
  card.append(list);

  const form = el('form');
  const grid = el('div', undefined, 'grid');
  const nameLabel = el('label', 'New artist name');
  const name = el('input');
  name.required = true;
  name.placeholder = 'e.g. Sofia Rivera';
  nameLabel.append(name);
  const bioLabel = el('label', 'Bio');
  const bio = el('input');
  bio.placeholder = 'Short bio shown in the room';
  bioLabel.append(bio);
  grid.append(nameLabel, bioLabel);
  const add = el('button', 'Add artist + room', 'primary');
  add.type = 'submit';
  const row = el('div', undefined, 'row');
  row.append(add);
  form.append(grid, row);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const id = name.value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `artist-${Date.now()}`;
    if (data.artists.some((artist) => artist.id === id)) {
      alert('An artist with that name already has a room.');
      return;
    }
    data.artists.push({ id, name: name.value.trim(), bio: bio.value.trim() });
    save();
    render();
  });
  card.append(form);
  return card;
}

function artworkFormCard(): HTMLElement {
  const editing = editingId ? data.artworks.find((work) => work.id === editingId) : undefined;
  const card = el('section', undefined, 'card');
  card.append(el('h2', editing ? `Edit painting — ${editing.title}` : 'Add a painting to the room'));

  const form = el('form');
  const grid = el('div', undefined, 'grid');

  const titleLabel = el('label', 'Title');
  const title = el('input');
  title.required = true;
  title.value = editing?.title ?? '';
  titleLabel.append(title);

  const yearLabel = el('label', 'Year');
  const year = el('input');
  year.value = editing?.year ?? '';
  year.placeholder = 'e.g. 2026';
  yearLabel.append(year);

  const roomLabel = el('label', 'Room (artist)');
  const room = el('select');
  const roomOptions = session?.role === 'admin' ? data.artists : data.artists.filter((artist) => artist.id === (session as { artistId: string }).artistId);
  for (const artist of roomOptions) room.append(new Option(artist.name, artist.id));
  room.value = editing?.artistId ?? roomOptions[0]?.id ?? '';
  room.disabled = session?.role !== 'admin';
  roomLabel.append(room);

  const widthLabel = el('label', 'Width (m)');
  const width = el('input');
  width.type = 'number';
  width.step = '0.01';
  width.min = '0.1';
  width.value = String(editing?.width ?? 1);
  widthLabel.append(width);

  const heightLabel = el('label', 'Height (m)');
  const height = el('input');
  height.type = 'number';
  height.step = '0.01';
  height.min = '0.1';
  height.value = String(editing?.height ?? 1.2);
  heightLabel.append(height);

  const urlLabel = el('label', 'Image URL');
  const url = el('input');
  url.type = 'url';
  url.placeholder = 'https://…';
  url.value = editing && !editing.image.startsWith('data:') ? editing.image : '';
  urlLabel.append(url);

  const fileLabel = el('label', '…or upload image (demo: stored in this browser; production: R2)');
  const file = el('input');
  file.type = 'file';
  file.accept = 'image/*';
  fileLabel.append(file);

  grid.append(titleLabel, yearLabel, roomLabel, widthLabel, heightLabel, urlLabel, fileLabel);

  const preview = el('img');
  preview.alt = 'Painting preview';
  preview.style.cssText = 'max-width:16rem;max-height:12rem;border-radius:12px;display:none';
  if (editing?.image) {
    preview.src = editing.image;
    preview.style.display = 'block';
  }
  let uploadedDataUrl = '';
  file.addEventListener('change', () => {
    const chosen = file.files?.[0];
    if (!chosen) return;
    const reader = new FileReader();
    reader.onload = () => {
      uploadedDataUrl = String(reader.result);
      preview.src = uploadedDataUrl;
      preview.style.display = 'block';
    };
    reader.readAsDataURL(chosen);
  });
  url.addEventListener('input', () => {
    if (url.value) {
      preview.src = url.value;
      preview.style.display = 'block';
    }
  });

  const submit = el('button', editing ? 'Save changes' : 'Hang painting in room', 'primary');
  submit.type = 'submit';
  const row = el('div', undefined, 'row');
  row.append(submit);
  if (editing) {
    const cancel = el('button', 'Cancel edit');
    cancel.type = 'button';
    cancel.addEventListener('click', () => {
      editingId = null;
      render();
    });
    row.append(cancel);
  }
  form.append(grid, preview, row);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const image = uploadedDataUrl || url.value.trim() || editing?.image || '';
    if (!image) {
      alert('Add an image URL or upload an image first.');
      return;
    }
    const record: ArtworkRecord = {
      id: editing?.id ?? `work-${Date.now()}`,
      artistId: room.value,
      title: title.value.trim(),
      year: year.value.trim(),
      image,
      width: Math.max(0.1, Number(width.value) || 1),
      height: Math.max(0.1, Number(height.value) || 1.2),
    };
    if (editing) data.artworks = data.artworks.map((work) => (work.id === editing.id ? record : work));
    else data.artworks.push(record);
    editingId = null;
    save();
    render();
  });
  card.append(form);
  return card;
}

function artworksCard(): HTMLElement {
  const card = el('section', undefined, 'card');
  const works = visibleArtworks();
  card.append(el('h2', session?.role === 'admin' ? `All paintings (${works.length})` : `My room — ${works.length} painting${works.length === 1 ? '' : 's'}`));
  const grid = el('div', undefined, 'works');
  for (const work of works) {
    const box = el('article', undefined, 'work');
    const image = el('img');
    image.src = work.image;
    image.alt = work.title;
    image.loading = 'lazy';
    const body = el('div');
    body.append(el('strong', work.title), el('span', `${artistName(work.artistId)}${work.year ? ` · ${work.year}` : ''} · ${work.width}×${work.height} m`));
    const row = el('div', undefined, 'row');
    const edit = el('button', 'Edit');
    edit.addEventListener('click', () => {
      editingId = work.id;
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
    const remove = el('button', 'Remove', 'danger');
    remove.addEventListener('click', () => {
      if (!confirm(`Remove "${work.title}" from the room?`)) return;
      data.artworks = data.artworks.filter((entry) => entry.id !== work.id);
      if (editingId === work.id) editingId = null;
      save();
      render();
    });
    row.append(edit, remove);
    body.append(row);
    box.append(image, body);
    grid.append(box);
  }
  if (works.length === 0) grid.append(el('p', 'No paintings yet. Add the first one above.', 'muted'));
  card.append(grid);
  return card;
}

function dataCard(): HTMLElement {
  const card = el('section', undefined, 'card');
  card.append(el('h2', 'Catalog data'));
  card.append(el('p', 'Export the current catalog as JSON (the shape the Cloudflare Worker/D1 API will serve), or reset the demo to the seeded artist rooms.', 'muted'));
  const row = el('div', undefined, 'row');
  const exportButton = el('button', 'Export catalog JSON');
  exportButton.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'naiam-art-museum-catalog.json';
    link.click();
    URL.revokeObjectURL(link.href);
  });
  const reset = el('button', 'Reset demo data', 'danger');
  reset.addEventListener('click', () => {
    if (!confirm('Reset artists and paintings to the demo seed?')) return;
    data = seedData();
    editingId = null;
    save();
    render();
  });
  row.append(exportButton, reset);
  card.append(row);
  return card;
}

render();
