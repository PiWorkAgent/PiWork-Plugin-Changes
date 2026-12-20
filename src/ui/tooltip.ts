/**
 * Tooltips for any element with `data-tip`, styled like the host's.
 *
 * Native `title` tips are slow, unstyled and never appear on a disabled
 * button, which is exactly where the reason matters ("没有可提交的变更").
 * The target is found with `elementFromPoint` on pointer moves, so disabled
 * controls get their tip too.
 */

const SHOW_DELAY_MS = 450;
/** Moving from one tip to the next right away skips the delay. */
const WARM_MS = 400;
const GAP = 4;
const MARGIN = 6;

const bubble = document.createElement('div');
bubble.className = 'tip';
bubble.setAttribute('role', 'tooltip');
bubble.hidden = true;

let target: HTMLElement | null = null;
/** The element just clicked: its tip stays away until the pointer leaves it. */
let suppressed: HTMLElement | null = null;
let timer = 0;
let lastHiddenAt = 0;

/** Set (or clear) an element's tip; a tip on screen follows the change. */
export function setTip(el: HTMLElement, text: string | null | undefined): void {
  if (text) el.dataset.tip = text;
  else delete el.dataset.tip;
  if (el !== target || bubble.hidden) return;
  if (text) show();
  else hide();
}

function place(): void {
  if (!target) return;
  const anchor = target.getBoundingClientRect();
  const box = bubble.getBoundingClientRect();
  let top = anchor.bottom + GAP;
  if (top + box.height > window.innerHeight - MARGIN) top = anchor.top - GAP - box.height;
  top = Math.max(MARGIN, top);
  const centered = anchor.left + anchor.width / 2 - box.width / 2;
  const left = Math.min(Math.max(MARGIN, centered), window.innerWidth - box.width - MARGIN);
  bubble.style.top = `${Math.round(top)}px`;
  bubble.style.left = `${Math.round(Math.max(MARGIN, left))}px`;
}

function show(): void {
  const text = target?.isConnected ? target.dataset.tip : undefined;
  if (!text) {
    hide();
    return;
  }
  bubble.textContent = text;
  bubble.hidden = false;
  place();
}

function hide(): void {
  window.clearTimeout(timer);
  if (!bubble.hidden) {
    bubble.hidden = true;
    lastHiddenAt = Date.now();
  }
}

function tipAt(x: number, y: number): HTMLElement | null {
  const el = document.elementFromPoint(x, y);
  return el ? el.closest<HTMLElement>('[data-tip]') : null;
}

export function installTooltips(): void {
  document.body.append(bubble);
  document.addEventListener(
    'pointermove',
    (event) => {
      if (event.pointerType !== 'mouse') return;
      const next = tipAt(event.clientX, event.clientY);
      if (next !== suppressed) suppressed = null;
      if (next === target) return;
      hide();
      target = next;
      if (!next || next === suppressed) return;
      const warm = Date.now() - lastHiddenAt < WARM_MS;
      timer = window.setTimeout(show, warm ? 0 : SHOW_DELAY_MS);
    },
    { passive: true },
  );
  document.addEventListener(
    'pointerdown',
    () => {
      suppressed = target;
      hide();
    },
    true,
  );
  document.documentElement.addEventListener('pointerleave', () => {
    hide();
    target = null;
  });
  document.addEventListener('scroll', hide, { capture: true, passive: true });
  document.addEventListener('keydown', hide, true);
  window.addEventListener('blur', hide);
}
