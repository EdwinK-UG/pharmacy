import './styles.css';

/* Theme toggle, mobile menu and click-to-load video embeds. Everything else works without JavaScript. */

const root = document.documentElement;

function currentTheme(): 'light' | 'dark' {
  const set = root.getAttribute('data-theme');
  if (set === 'light' || set === 'dark') return set;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

document.querySelectorAll<HTMLButtonElement>('[data-theme-toggle]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    try {
      localStorage.setItem('dawatill-theme', next);
    } catch {
      /* private browsing: the choice just is not remembered */
    }
  });
});

const menuBtn = document.querySelector<HTMLButtonElement>('[data-menu-toggle]');
const menu = document.getElementById('mobile-menu');
if (menuBtn && menu) {
  const set = (open: boolean) => {
    menu.classList.toggle('open', open);
    menuBtn.setAttribute('aria-expanded', String(open));
  };
  menuBtn.addEventListener('click', () => set(!menu.classList.contains('open')));
  menu.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('a')) set(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') set(false);
  });
}

/** An embed (for example YouTube) loads only when the person presses play: no third-party request before that. */
document.querySelectorAll<HTMLElement>('.video-embed').forEach((box) => {
  box.querySelector('[data-video-load]')?.addEventListener('click', () => {
    const url = box.dataset['embed'];
    if (!url || !url.startsWith('https://')) return;
    const frame = document.createElement('iframe');
    frame.src = url + (url.includes('?') ? '&' : '?') + 'autoplay=1';
    frame.title = 'DawaTill demo video';
    frame.allow = 'autoplay; fullscreen; picture-in-picture';
    frame.allowFullscreen = true;
    frame.referrerPolicy = 'strict-origin-when-cross-origin';
    box.replaceChildren(frame);
  });
});

/** The e-mail address is put together here, so a scraper that does not run scripts never sees it. */
document.querySelectorAll<HTMLAnchorElement>('a.obf-mail').forEach((a) => {
  const user = a.dataset['u'];
  const domain = a.dataset['d'];
  if (!user || !domain) return;
  const address = `${user}@${domain}`;
  a.href = `mailto:${address}`;
  a.textContent = address;
});
