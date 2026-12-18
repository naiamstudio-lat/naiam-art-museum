/**
 * Vanguardiart — public artist open call (/artist).
 *
 * Flow: check quota -> artist fills the form -> on submit the client
 * first RESERVES a slot + the exact upload bytes (atomic, server-side)
 * and only then uploads. If the quota is full the artist is told
 * before any file leaves their device; once reserved, the submission
 * cannot fail because the quota filled up meanwhile. Submission is
 * idempotent: retries with the same key return the same result.
 */

import '@fontsource/dancing-script/latin-600.css';

type Locale = 'es' | 'en';

const STRINGS = {
  es: {
    title: 'Postulá tu sala — Vanguardiart',
    openMuseum: 'Entrar al museo',
    heroTitleA: 'Tu obra merece ',
    heroTitleB: 'su propia sala',
    heroLead:
      'Abrimos cupo para artistas que quieran presentar sus obras en Vanguardiart, el museo virtual 3D donde cada artista tiene su sala y su link directo para compartir.',
    heroLead2:
      'Esto es una postulación a curaduría: revisamos cada propuesta y te contactamos por email si tu sala avanza. Enviar el formulario no garantiza la aceptación.',
    quotaLoading: 'Consultando cupo…',
    quotaOpen: (n: number) => `Cupo abierto · quedan ${n} ${n === 1 ? 'lugar' : 'lugares'}`,
    quotaFull: 'Cupo completo por ahora',
    quotaFullLead:
      'Completamos el cupo de postulaciones de esta tanda. Seguinos en Instagram para enterarte cuando abramos la próxima.',
    quotaClosed: 'Postulaciones cerradas por ahora',
    formTitle: 'Postulación de artista',
    artistName: 'Nombre artístico *',
    realName: 'Nombre real',
    realNameHint: 'Opcional, solo para contactarte.',
    email: 'Email *',
    city: 'Ciudad *',
    country: 'País *',
    discipline: 'Disciplina / técnica *',
    disciplinePlaceholder: 'Ej.: óleo sobre lienzo, acuarela, arte digital…',
    bio: 'Bio breve *',
    bioHint: 'Quién sos y qué hace tu obra, en pocas líneas.',
    instagram: 'Instagram',
    instagramHint: 'Tu usuario, ej.: @tuusuario',
    website: 'Web',
    portfolio: 'Portfolio',
    urlHint: 'Link https://…',
    exhibitionTitle: 'Título tentativo de tu muestra',
    artworkCount: '¿Cuántas obras tenés listas?',
    message: 'Mensaje',
    messageHint: 'Opcional: lo que quieras contarnos.',
    worksTitle: 'Obras de muestra (opcional)',
    worksLead: 'Hasta 4 imágenes, 4 MB cada una, 12 MB en total. Solo las ve el equipo de curaduría; no se publican.',
    work: (n: number) => `Obra ${n}`,
    workTitle: 'Título',
    workTechnique: 'Técnica',
    workYear: 'Año',
    terms:
      'Acepto que Vanguardiart use los datos e imágenes que envío solo para evaluar mi postulación y contactarme. Entiendo que es una postulación a curaduría y que enviarla no garantiza una sala.',
    captchaNote: 'Completá la verificación para enviar.',
    captchaExpired: 'La verificación venció, completala de nuevo.',
    captchaError: 'No pudimos cargar la verificación. Recargá la página.',
    submit: 'Enviar postulación',
    reserving: 'Reservando tu lugar…',
    sending: 'Enviando…',
    successTitle: '¡Postulación recibida!',
    successLead:
      'Gracias por postularte. Revisamos cada propuesta a mano y te escribimos al email que dejaste si tu sala avanza.',
    quotaFullError: 'El cupo se completó justo ahora. No se subió ningún archivo.',
    fileTooBig: 'Cada imagen puede pesar hasta 4 MB y el total hasta 12 MB.',
    genericError: 'Algo falló al enviar. Tu lugar sigue reservado unos minutos: probá de nuevo.',
    requiredError: 'Revisá los campos marcados: falta completar algo obligatorio.',
    footerNote: 'Museo virtual 3D · una sala por artista',
  },
  en: {
    title: 'Apply for your room — Vanguardiart',
    openMuseum: 'Enter the museum',
    heroTitleA: 'Your work deserves ',
    heroTitleB: 'its own room',
    heroLead:
      'We are opening spots for artists who want to present their work in Vanguardiart, the 3D virtual museum where every artist has their own room and a direct link to share.',
    heroLead2:
      'This is an application for curatorial review: we read every proposal and contact you by email if your room moves forward. Submitting does not guarantee acceptance.',
    quotaLoading: 'Checking availability…',
    quotaOpen: (n: number) => `Open call · ${n} ${n === 1 ? 'spot' : 'spots'} left`,
    quotaFull: 'This round is full',
    quotaFullLead:
      'We have filled the application quota for this round. Follow us on Instagram to hear when the next one opens.',
    quotaClosed: 'Applications are closed for now',
    formTitle: 'Artist application',
    artistName: 'Artist name *',
    realName: 'Real name',
    realNameHint: 'Optional, only so we can contact you.',
    email: 'Email *',
    city: 'City *',
    country: 'Country *',
    discipline: 'Discipline / technique *',
    disciplinePlaceholder: 'E.g. oil on canvas, watercolor, digital art…',
    bio: 'Short bio *',
    bioHint: 'Who you are and what your work does, in a few lines.',
    instagram: 'Instagram',
    instagramHint: 'Your handle, e.g. @yourhandle',
    website: 'Website',
    portfolio: 'Portfolio',
    urlHint: 'https:// link',
    exhibitionTitle: 'Working title of your exhibition',
    artworkCount: 'How many works do you have ready?',
    message: 'Message',
    messageHint: 'Optional: anything you want to tell us.',
    worksTitle: 'Sample works (optional)',
    worksLead: 'Up to 4 images, 4 MB each, 12 MB total. Only the curatorial team sees them; they are not published.',
    work: (n: number) => `Work ${n}`,
    workTitle: 'Title',
    workTechnique: 'Technique',
    workYear: 'Year',
    terms:
      'I agree that Vanguardiart may use the data and images I send only to evaluate my application and contact me. I understand this is a curatorial application and submitting does not guarantee a room.',
    captchaNote: 'Complete the verification to submit.',
    captchaExpired: 'Verification expired, please complete it again.',
    captchaError: 'We could not load the verification. Please reload the page.',
    submit: 'Submit application',
    reserving: 'Reserving your spot…',
    sending: 'Sending…',
    successTitle: 'Application received!',
    successLead:
      'Thanks for applying. We review every proposal by hand and will email you if your room moves forward.',
    quotaFullError: 'The quota filled up just now. No files were uploaded.',
    fileTooBig: 'Each image can be up to 4 MB, 12 MB in total.',
    genericError: 'Something failed while sending. Your spot stays reserved for a few minutes: please try again.',
    requiredError: 'Please check the marked fields: something required is missing.',
    footerNote: '3D virtual museum · one room per artist',
  },
} as const;

const base = import.meta.env.BASE_URL;
const root = document.querySelector<HTMLElement>('#artist-app')!;

let locale: Locale = new URLSearchParams(location.search).get('lang') === 'en' ? 'en' : 'es';
const t = () => STRINGS[locale];

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

async function apiJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${base}api/${path}`, {
    credentials: 'same-origin',
    ...init,
    headers: { 'x-naiam-admin': '1', ...(init.headers ?? {}) },
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (!response.ok) {
    const error = new Error(data.error ?? `Request failed (${response.status})`) as Error & { code?: string };
    error.code = data.code;
    throw error;
  }
  return data;
}

// ------------------------------------------------------------- Turnstile
interface TurnstileApi {
  render(element: HTMLElement, options: Record<string, unknown>): string;
  reset(widgetId?: string): void;
}
let turnstileToken = '';
let turnstileWidget: string | undefined;
let turnstileApi: TurnstileApi | null = null;

async function mountTurnstile(mount: HTMLElement, note: HTMLElement, onToken: () => void): Promise<void> {
  try {
    const [config] = await Promise.all([
      apiJson<{ turnstileSiteKey: string | null }>('config'),
      new Promise<void>((resolve, reject) => {
        if ((window as unknown as { turnstile?: TurnstileApi }).turnstile) return resolve();
        const script = document.createElement('script');
        script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        script.async = true;
        script.defer = true;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error('turnstile unavailable'));
        document.head.append(script);
      }),
    ]);
    turnstileApi = (window as unknown as { turnstile?: TurnstileApi }).turnstile ?? null;
    if (!config.turnstileSiteKey || !turnstileApi || !mount.isConnected) throw new Error('turnstile unavailable');
    turnstileWidget = turnstileApi.render(mount, {
      sitekey: config.turnstileSiteKey,
      action: 'artist-application',
      theme: 'dark',
      language: locale,
      size: 'flexible',
      callback: (value: string) => {
        turnstileToken = value;
        note.textContent = '';
        onToken();
      },
      'expired-callback': () => {
        turnstileToken = '';
        note.textContent = t().captchaExpired;
        onToken();
      },
      'error-callback': () => {
        turnstileToken = '';
        note.textContent = t().captchaError;
        onToken();
      },
    });
  } catch {
    note.textContent = t().captchaError;
  }
}

function resetTurnstile(note: HTMLElement): void {
  turnstileToken = '';
  note.textContent = t().captchaNote;
  try {
    turnstileApi?.reset(turnstileWidget);
  } catch {
    // Widget gone after re-render; a fresh one mounts with the form.
  }
}

// ------------------------------------------------------------------ form
interface QuotaStatus {
  open: boolean;
  closedByAdmin: boolean;
  remainingSlots: number;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

let quota: QuotaStatus | null = null;
let submitted = false;
// One idempotency key per page session: double clicks and retries of
// the same submission can never consume two slots.
const idempotencyKey = crypto.randomUUID().replace(/-/g, '');

function field(labelText: string, input: HTMLElement, hint?: string): HTMLLabelElement {
  const label = el('label', labelText);
  if (hint) label.append(el('span', hint, 'hint'));
  label.append(input);
  return label;
}
function textInput(placeholder = ''): HTMLInputElement {
  const input = el('input');
  input.placeholder = placeholder;
  return input;
}

function render(): void {
  document.title = t().title;
  document.documentElement.lang = locale;
  root.replaceChildren();

  const header = el('header');
  const brand = el('a', undefined, 'brand');
  brand.href = base;
  const logo = el('img');
  logo.src = `${base}naiam-logo-transparent.png`;
  logo.alt = 'Naiam Studio';
  brand.append(el('span', 'Vanguardiart', 'brand-signature'), el('span', 'by', 'brand-by'), logo);
  const nav = el('nav');
  const museum = el('a', t().openMuseum, 'button');
  museum.href = base;
  const toggle = el('span', undefined, 'lang-toggle');
  for (const code of ['es', 'en'] as Locale[]) {
    const button = el('button', code.toUpperCase(), code === locale ? 'is-active' : undefined);
    button.type = 'button';
    button.addEventListener('click', () => {
      if (locale === code) return;
      locale = code;
      const url = new URL(location.href);
      if (code === 'en') url.searchParams.set('lang', 'en');
      else url.searchParams.delete('lang');
      history.replaceState(null, '', url);
      render();
    });
    toggle.append(button);
  }
  nav.append(museum, toggle);
  header.append(brand, nav);

  const main = el('main');
  const hero = el('section', undefined, 'hero');
  const heading = el('h1');
  heading.append(document.createTextNode(t().heroTitleA), el('span', t().heroTitleB, 'accent'));
  hero.append(heading, el('p', t().heroLead), el('p', t().heroLead2));
  const quotaBadge = el('p', undefined, 'quota');
  if (!quota) quotaBadge.textContent = t().quotaLoading;
  else if (quota.open) quotaBadge.textContent = t().quotaOpen(quota.remainingSlots);
  else {
    quotaBadge.textContent = quota.closedByAdmin ? t().quotaClosed : t().quotaFull;
    quotaBadge.classList.add('full');
  }
  hero.append(quotaBadge);
  main.append(hero);

  if (submitted) {
    const card = el('section', undefined, 'card success');
    card.append(el('h2', t().successTitle), el('p', t().successLead));
    const back = el('a', t().openMuseum, 'button primary');
    back.href = base;
    card.append(back);
    main.append(card);
  } else if (quota && !quota.open) {
    const card = el('section', undefined, 'card');
    card.append(el('h2', quota.closedByAdmin ? t().quotaClosed : t().quotaFull), el('p', t().quotaFullLead, 'muted'));
    const ig = el('a', '@vanguardiart_', 'button');
    ig.href = 'https://www.instagram.com/vanguardiart_/';
    ig.target = '_blank';
    ig.rel = 'noopener';
    card.append(ig);
    main.append(card);
  } else {
    main.append(applicationForm());
  }

  const footer = el('footer');
  const footerLogo = el('img');
  footerLogo.src = `${base}naiam-logo-transparent.png`;
  footerLogo.alt = 'Naiam Studio';
  const footerLink = el('a', 'naiamstudio.com');
  footerLink.href = 'https://naiamstudio.com';
  footerLink.target = '_blank';
  footerLink.rel = 'noopener';
  footer.append(
    el('span', 'Vanguardiart', 'brand-signature'),
    el('span', 'by'),
    footerLogo,
    el('span', `· ${t().footerNote} ·`),
    footerLink,
  );
  main.append(footer);
  root.append(header, main);
}

function applicationForm(): HTMLElement {
  const card = el('section', undefined, 'card');
  card.append(el('h2', t().formTitle));
  const form = el('form');
  form.noValidate = false;

  const artistName = textInput();
  artistName.required = true;
  artistName.maxLength = 120;
  artistName.autocomplete = 'name';
  const realName = textInput();
  realName.maxLength = 120;
  realName.autocomplete = 'name';
  const email = textInput('you@example.com');
  email.type = 'email';
  email.required = true;
  email.maxLength = 254;
  email.autocomplete = 'email';
  const city = textInput();
  city.required = true;
  city.maxLength = 120;
  const country = textInput();
  country.required = true;
  country.maxLength = 120;
  const discipline = textInput(t().disciplinePlaceholder);
  discipline.required = true;
  discipline.maxLength = 200;
  const bio = el('textarea');
  bio.required = true;
  bio.minLength = 20;
  bio.maxLength = 1500;
  const instagram = textInput('@tuusuario');
  instagram.maxLength = 300;
  const website = textInput('https://…');
  website.type = 'url';
  website.maxLength = 500;
  const portfolio = textInput('https://…');
  portfolio.type = 'url';
  portfolio.maxLength = 500;
  const exhibitionTitle = textInput();
  exhibitionTitle.maxLength = 160;
  const artworkCount = textInput();
  artworkCount.type = 'number';
  artworkCount.min = '0';
  artworkCount.max = '500';
  const message = el('textarea');
  message.maxLength = 2000;

  const grid1 = el('div', undefined, 'grid');
  grid1.append(
    field(t().artistName, artistName),
    field(t().realName, realName, t().realNameHint),
    field(t().email, email),
    field(t().city, city),
    field(t().country, country),
    field(t().discipline, discipline),
  );
  const grid2 = el('div', undefined, 'grid');
  grid2.append(
    field(t().instagram, instagram, t().instagramHint),
    field(t().website, website, t().urlHint),
    field(t().portfolio, portfolio, t().urlHint),
    field(t().exhibitionTitle, exhibitionTitle),
    field(t().artworkCount, artworkCount),
  );

  const worksBlock = el('div');
  worksBlock.append(el('h2', t().worksTitle), el('p', t().worksLead, 'muted small'));
  const workInputs: { file: HTMLInputElement; title: HTMLInputElement; technique: HTMLInputElement; year: HTMLInputElement }[] = [];
  for (let i = 1; i <= 4; i++) {
    const slot = el('div', undefined, 'work-slot');
    slot.append(el('h3', t().work(i)));
    const file = el('input');
    file.type = 'file';
    file.accept = 'image/jpeg,image/png,image/webp,image/avif,image/gif';
    const title = textInput();
    title.maxLength = 200;
    const technique = textInput();
    technique.maxLength = 200;
    const year = textInput();
    year.maxLength = 40;
    const grid = el('div', undefined, 'grid');
    grid.append(field(t().workTitle, title), field(t().workTechnique, technique), field(t().workYear, year));
    slot.append(file, grid);
    worksBlock.append(slot);
    workInputs.push({ file, title, technique, year });
  }

  const termsLabel = el('label', undefined, 'terms');
  const terms = el('input');
  terms.type = 'checkbox';
  terms.required = true;
  termsLabel.append(terms, el('span', t().terms));

  const captchaNote = el('p', t().captchaNote, 'muted small');
  captchaNote.setAttribute('aria-live', 'polite');
  const captchaMount = el('div', undefined, 'turnstile-mount');
  const captchaWrap = el('div', undefined, 'turnstile-wrap');
  captchaWrap.append(captchaNote, captchaMount);

  const formError = el('p', '', 'form-error');
  formError.hidden = true;
  formError.setAttribute('aria-live', 'polite');

  const submit = el('button', t().submit, 'primary');
  submit.type = 'submit';
  submit.disabled = true;
  void mountTurnstile(captchaMount, captchaNote, () => {
    submit.disabled = !turnstileToken;
  });

  form.append(
    grid1,
    field(t().bio, bio, t().bioHint),
    grid2,
    field(t().message, message, t().messageHint),
    worksBlock,
    termsLabel,
    captchaWrap,
    formError,
    submit,
  );

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void (async () => {
      formError.hidden = true;
      if (!form.reportValidity()) {
        formError.textContent = t().requiredError;
        formError.hidden = false;
        return;
      }
      const files = workInputs
        .map((work, index) => ({ ...work, index: index + 1, chosen: work.file.files?.[0] ?? null }))
        .filter((work) => work.chosen);
      const totalBytes = files.reduce((sum, work) => sum + (work.chosen?.size ?? 0), 0);
      if (files.some((work) => (work.chosen?.size ?? 0) > 4 * 1024 * 1024) || totalBytes > 12 * 1024 * 1024) {
        formError.textContent = t().fileTooBig;
        formError.hidden = false;
        return;
      }
      submit.disabled = true;
      try {
        // 1) Reserve slot + bytes atomically. If the quota just filled,
        //    we stop here: no file has been uploaded yet.
        submit.textContent = t().reserving;
        const reservation = await apiJson<{ reservationId?: string; alreadySubmitted?: boolean }>(
          'artist-applications/reserve',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              idempotencyKey,
              email: email.value.trim(),
              fileSizes: files.map((work) => work.chosen?.size ?? 0),
              turnstileToken,
            }),
          },
        );
        if (reservation.alreadySubmitted) {
          submitted = true;
          render();
          return;
        }
        // 2) Upload against the reservation; quota can no longer fail us.
        submit.textContent = t().sending;
        const data = new FormData();
        data.set('idempotencyKey', idempotencyKey);
        data.set('reservationId', reservation.reservationId ?? '');
        data.set('artistName', artistName.value.trim());
        data.set('realName', realName.value.trim());
        data.set('email', email.value.trim());
        data.set('city', city.value.trim());
        data.set('country', country.value.trim());
        data.set('discipline', discipline.value.trim());
        data.set('bio', bio.value.trim());
        data.set('instagram', instagram.value.trim());
        data.set('website', website.value.trim());
        data.set('portfolio', portfolio.value.trim());
        data.set('exhibitionTitle', exhibitionTitle.value.trim());
        data.set('artworkCount', artworkCount.value.trim());
        data.set('message', message.value.trim());
        data.set('locale', locale);
        data.set('termsAccepted', terms.checked ? '1' : '0');
        for (const work of files) {
          data.set(`work${work.index}`, work.chosen!);
          data.set(`work${work.index}Title`, work.title.value.trim());
          data.set(`work${work.index}Technique`, work.technique.value.trim());
          data.set(`work${work.index}Year`, work.year.value.trim());
        }
        await apiJson('artist-applications', { method: 'POST', body: data });
        submitted = true;
        render();
        window.scrollTo({ top: 0 });
      } catch (error) {
        const code = (error as Error & { code?: string }).code;
        formError.textContent =
          code === 'quota_full' || code === 'applications_closed'
            ? t().quotaFullError
            : error instanceof Error && error.message
              ? error.message
              : t().genericError;
        formError.hidden = false;
        submit.textContent = t().submit;
        resetTurnstile(captchaNote);
        submit.disabled = true;
        if (code === 'quota_full' || code === 'applications_closed') {
          quota = await apiJson<QuotaStatus>('artist-applications/status').catch(() => quota);
        }
      }
    })();
  });

  card.append(form);
  return card;
}

async function boot(): Promise<void> {
  // Default language by visitor country, like the museum; ?lang= wins.
  if (!new URLSearchParams(location.search).has('lang')) {
    const detected = await apiJson<{ suggestedLocale?: string }>('locale').catch(() => null);
    if (detected?.suggestedLocale === 'en') locale = 'en';
  }
  render();
  quota = await apiJson<QuotaStatus>('artist-applications/status').catch(() => null);
  render();
}

void boot();
