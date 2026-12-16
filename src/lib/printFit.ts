/**
 * Fit wide screens and reports on A4 when printing (Ctrl+P or the Print button).
 * Before printing, the widest table's narrowest possible width is measured. If it doesn't fit A4 portrait,
 * the page turns to landscape; if it still doesn't fit, the page is scaled down so the last column
 * (e.g. Closing balance) and its total always print. Screens marked data-print="landscape" always print landscape.
 */
const PORTRAIT_PX = 718;   // A4 portrait minus 10 mm margins, at 96 dpi
const LANDSCAPE_PX = 1062; // A4 landscape minus 8 mm margins

export function installPrintFit() {
  let style: HTMLStyleElement | null = null;
  const before = () => {
    const area = document.querySelector<HTMLElement>("main.print-area");
    if (!area) return;
    let need = 0;
    area.querySelectorAll<HTMLTableElement>("table").forEach(t => {
      if (t.closest(".no-print") || !t.offsetParent) return;
      const old = t.style.width;
      t.style.width = "min-content";                  // narrowest it can be (text may wrap; numbers don't)
      need = Math.max(need, t.getBoundingClientRect().width);
      t.style.width = old;
    });
    const forced = !!area.querySelector('[data-print="landscape"]');
    const landscape = forced || need > PORTRAIT_PX + 2;
    const avail = landscape ? LANDSCAPE_PX : PORTRAIT_PX;
    const zoom = need > avail ? Math.max(0.45, avail / need) : 1;
    style = document.createElement("style");
    style.id = "print-fit";
    style.textContent = `@page{size:A4 ${landscape ? "landscape" : "portrait"};margin:${landscape ? 8 : 10}mm}
      @media print{main.print-area{zoom:${zoom.toFixed(3)}}}`;
    document.head.appendChild(style);
    document.documentElement.dataset.printZoom = zoom.toFixed(3);
    document.documentElement.dataset.printOrientation = landscape ? "landscape" : "portrait";
  };
  const after = () => { style?.remove(); style = null; };
  window.addEventListener("beforeprint", before);
  window.addEventListener("afterprint", after);
  return { before, after };
}
