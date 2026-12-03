// The textarea remains the only editable surface. This ink layer paints only
// the Azure-confirmed characters that are still present in the current draft.
class AzureFinalFlash {
  constructor(editor, ink, readDraft) {
    this.editor = editor;
    this.ink = ink;
    this.readDraft = readDraft;
    this.colors = new WeakMap();
    this.until = 0;
    this.frame = 0;
    this.timer = 0;
    editor.addEventListener('scroll', () => this.align());
    editor.addEventListener('select', () => this.refresh());
    document.addEventListener('selectionchange', () => this.refresh());
    new ResizeObserver(() => this.align()).observe(editor);
  }

  confirm(text, times, refs) {
    if (!text.length) return;
    const start = performance.now();
    for (let i = 0; i < text.length; i++) {
      const item = { char: text[i], start };
      if (times[i]) this.colors.set(times[i], item);
      if (refs[i]) this.colors.set(refs[i], item);
    }
    this.until = start + 1200;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.until = 0;
      this.colors = new WeakMap();
      this.ink.replaceChildren();
      this.ink.hidden = true;
    }, 1200);
    this.refresh();
  }

  align() {
    if (this.ink.hidden) return;
    const { editor, ink } = this;
    ink.style.left = editor.clientLeft + 'px';
    ink.style.top = editor.clientTop + 'px';
    ink.style.width = editor.clientWidth + 'px';
    ink.style.height = editor.clientHeight + 'px';
    ink.scrollTop = editor.scrollTop;
    ink.scrollLeft = editor.scrollLeft;
  }

  refresh() {
    if (!this.until || this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.paint();
    });
  }

  paint() {
    const { editor, ink } = this;
    const { marks, composing } = this.readDraft();
    const now = performance.now();
    if (composing || now >= this.until) { ink.hidden = true; return; }
    const text = editor.value, fragment = document.createDocumentFragment();
    const selectedStart = editor.selectionStart, selectedEnd = editor.selectionEnd;
    let drawn = false, left = 0, color = null;
    for (let i = 0; i <= text.length; i++) {
      const mark = marks[i], item = this.colors.get(mark);
      const visible = item && !mark.deskEdited && item.char === text[i] && now - item.start < 1200 &&
        (i < selectedStart || i >= selectedEnd);
      const next = visible ? item.start : null;
      if (next === color && i < text.length) continue;
      if (i > left) {
        const run = text.slice(left, i);
        if (color === null) fragment.append(run);
        else {
          const span = document.createElement('span');
          span.textContent = run;
          span.style.animationDelay = (color - now) + 'ms';
          fragment.append(span);
          drawn = true;
        }
      }
      color = next;
      left = i;
    }
    ink.hidden = !drawn;
    if (drawn) {
      if (text.endsWith('\n')) fragment.append('\u200b');
      ink.replaceChildren(fragment);
      this.align();
    }
  }
}
window.AzureFinalFlash = AzureFinalFlash;
