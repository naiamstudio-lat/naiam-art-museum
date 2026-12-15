import { INSTAGRAM_ICON } from './icons';

/**
 * Vanguardiart social profiles. Only confirmed handles belong here;
 * add future networks as new entries and every follow button in the
 * museum (navbar, event popup, help) picks them up from this config.
 */
export interface SocialLink {
  id: string;
  name: string;
  handle: string;
  url: string;
  icon: string;
}

export const SOCIAL_LINKS: readonly SocialLink[] = [
  {
    id: 'instagram',
    name: 'Instagram',
    handle: '@vanguardiart_',
    url: 'https://www.instagram.com/vanguardiart_/',
    icon: INSTAGRAM_ICON,
  },
];

/** The primary social profile promoted by the follow buttons. */
export const PRIMARY_SOCIAL: SocialLink = SOCIAL_LINKS[0];

export interface FollowLink {
  element: HTMLAnchorElement;
  /** Visible label span; caller sets its text per language. */
  label: HTMLSpanElement;
}

/**
 * "Follow us" anchor for the primary social profile: brand icon plus a
 * label span the caller localizes. Opens in a new tab, safely.
 */
export function createFollowLink(className: string): FollowLink {
  const element = document.createElement('a');
  element.className = className;
  element.href = PRIMARY_SOCIAL.url;
  element.target = '_blank';
  element.rel = 'noopener noreferrer';
  element.dataset.social = PRIMARY_SOCIAL.id;
  element.innerHTML = PRIMARY_SOCIAL.icon;
  const label = document.createElement('span');
  label.className = 'follow-link__label';
  element.append(label);
  return { element, label };
}
