import { language, onLanguageChange, setLanguage, type Language } from './language';
import { t } from './strings';

/**
 * Compact "ES | EN" selector for the museum navbar and the admin
 * header. Switching is instant (listeners re-render) and persists.
 * Styling lives with each host (.lang-toggle in style.css / admin.html).
 */
export function createLanguageToggle(): HTMLElement {
  const group = document.createElement('div');
  group.className = 'lang-toggle';
  group.setAttribute('role', 'group');
  const buttons = new Map<Language, HTMLButtonElement>();
  for (const code of ['es', 'en'] as const) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = code.toUpperCase();
    button.dataset.lang = code;
    button.addEventListener('click', () => setLanguage(code));
    buttons.set(code, button);
    group.append(button);
  }
  const sync = () => {
    group.setAttribute('aria-label', t().language.group);
    for (const [code, button] of buttons) {
      const active = code === language();
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    }
  };
  sync();
  onLanguageChange(sync);
  return group;
}
