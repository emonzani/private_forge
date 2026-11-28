const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

export interface ModalDialogOptions {
  onClose: () => void;
  isDirty?: () => boolean;
  confirmMessage?: string;
}

/** Stack of active modal backdrops so nested modals only handle Escape/Tab on the topmost one. */
const activeBackdrops: HTMLElement[] = [];

/**
 * Svelte action for `.modal-backdrop` elements:
 * - Traps keyboard focus inside the topmost modal (Tab / Shift+Tab) via window listener
 * - Moves initial focus into the modal and restores previous focus on destroy
 * - Dismisses on backdrop click or Escape (prompting if `isDirty()` returns true)
 */
export function modalDialog(backdropEl: HTMLElement, initialOpts: ModalDialogOptions) {
  let opts = initialOpts;
  let destroyed = false;
  const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  activeBackdrops.push(backdropEl);
  const isTopmost = () => activeBackdrops[activeBackdrops.length - 1] === backdropEl;

  const getFocusable = (): HTMLElement[] =>
    Array.from(backdropEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (el) => el.offsetParent !== null || el === document.activeElement,
    );

  const tryClose = () => {
    if (opts.isDirty?.()) {
      const ok = window.confirm(opts.confirmMessage ?? "Discard unsaved changes?");
      if (!ok) return;
    }
    opts.onClose();
  };

  // Initial focus (cancelled if modal unmounts before next frame)
  const rafId = requestAnimationFrame(() => {
    if (destroyed || !backdropEl.isConnected) return;
    const focusables = getFocusable();
    const preferred = focusables.find((el) => !el.classList.contains("icon-btn")) ?? focusables[0];
    if (preferred) {
      preferred.focus();
    } else {
      backdropEl.setAttribute("tabindex", "-1");
      backdropEl.focus();
    }
  });

  const onKeydown = (e: KeyboardEvent) => {
    if (destroyed || !isTopmost()) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      tryClose();
      return;
    }
    if (e.key !== "Tab") return;
    const focusables = getFocusable();
    if (focusables.length === 0) {
      e.preventDefault();
      return;
    }
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    if (e.shiftKey) {
      if (document.activeElement === first || !backdropEl.contains(document.activeElement)) {
        e.preventDefault();
        last.focus();
      }
    } else if (document.activeElement === last || !backdropEl.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
    }
  };

  let mouseDownOnBackdrop = false;
  const onMousedown = (e: MouseEvent) => {
    mouseDownOnBackdrop = e.target === backdropEl;
  };
  const onClick = (e: MouseEvent) => {
    if (mouseDownOnBackdrop && e.target === backdropEl) {
      tryClose();
    }
    mouseDownOnBackdrop = false;
  };

  window.addEventListener("keydown", onKeydown);
  backdropEl.addEventListener("mousedown", onMousedown);
  backdropEl.addEventListener("click", onClick);

  return {
    update(nextOpts: ModalDialogOptions) {
      opts = nextOpts;
    },
    destroy() {
      destroyed = true;
      cancelAnimationFrame(rafId);
      const idx = activeBackdrops.lastIndexOf(backdropEl);
      if (idx >= 0) activeBackdrops.splice(idx, 1);
      window.removeEventListener("keydown", onKeydown);
      backdropEl.removeEventListener("mousedown", onMousedown);
      backdropEl.removeEventListener("click", onClick);
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    },
  };
}
