/**
 * Fit wide screens and reports on A4 when printing (Ctrl+P or the Print button).
 * Before printing, the widest table's narrowest possible width is measured. If it doesn't fit A4 portrait,
 * the page turns to landscape; if it still doesn't fit, the page is scaled down so the last column
 * (e.g. Closing balance) and its total always print. Screens marked data-print="landscape" always print landscape.
 */
import { pageFooterCss } from "./format";

const PORTRAIT_PX = 718;   // A4 portrait minus 10 mm margins, at 96 dpi
const LANDSCAPE_PX = 1062; // A4 landscape minus 8 mm margins

export function installPrintFit() {
  let style: HTMLStyleElement | null = null;
  const before = () => {
    const area = document.querySelector<HTMLElement>("main.print-area");
    if (!area) return;
    // Lay the page out at the printable width (screen-only parts hidden, scroll boxes opened) and see how
    // far the widest table reaches; tables that can't shrink further stick out past that width.
    const probe = document.createElement("style");
    probe.textContent = `html.pf-measure main.print-area{width:var(--pf-w)!important;max-width:none!important;min-width:0!important;padding:0!important;flex:none!important}
      html.pf-measure .no-print{display:none!important}
      html.pf-measure main.print-area .overflow-x-auto,html.pf-measure main.print-area .overflow-auto{overflow:visible!important}`;
    document.head.appendChild(probe);
    const html = document.documentElement;
    html.classList.add("pf-measure");
    const reach = (w: number) => {
      html.style.setProperty("--pf-w", `${w}px`);
      const left = area.getBoundingClientRect().left;
      let r = area.scrollWidth;
      area.querySelectorAll<HTMLElement>("table").forEach(t => { if (t.offsetParent) r = Math.max(r, t.getBoundingClientRect().right - left); });
      return r;
    };
    const forced = !!area.querySelector('[data-print="landscape"]');
    const needP = forced ? Infinity : reach(PORTRAIT_PX);
    const landscape = needP > PORTRAIT_PX + 2;
    const needL = landscape ? reach(LANDSCAPE_PX) : needP;
    html.classList.remove("pf-measure"); html.style.removeProperty("--pf-w"); probe.remove();
    const need = landscape ? needL : needP;
    const avail = landscape ? LANDSCAPE_PX : PORTRAIT_PX;
    const zoom = need > avail ? Math.max(0.45, avail / need) : 1;
    style = document.createElement("style");
    style.id = "print-fit";
    style.textContent = `@page{size:A4 ${landscape ? "landscape" : "portrait"};margin:${landscape ? 8 : 10}mm}
      @media print{main.print-area{zoom:${zoom.toFixed(3)}}}
      ${pageFooterCss([document.documentElement.dataset.company, area.querySelector<HTMLElement>("[data-print-title]")?.dataset.printTitle || area.querySelector("h1")?.textContent?.trim()].filter(Boolean).join(" · "))}`;
    document.head.appendChild(style);
    document.documentElement.dataset.printZoom = zoom.toFixed(3);
    document.documentElement.dataset.printOrientation = landscape ? "landscape" : "portrait";
  };
  const after = () => { style?.remove(); style = null; };
  window.addEventListener("beforeprint", before);
  window.addEventListener("afterprint", after);
  return { before, after };
}
