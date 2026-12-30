/**
 * Fit screens and reports on the paper in BOTH orientations (Ctrl+P or the Print button).
 * The page size / orientation is NOT locked, so the print dialog's Layout (Portrait / Landscape) stays free.
 * Before printing, the widest table's narrowest width is measured at the portrait and at the landscape width,
 * and a zoom is set for each orientation (CSS orientation media queries), so whichever the user picks, the
 * last column (e.g. Closing balance) and its total always print. Wide reports read best in Landscape.
 */
import { pageFooterCss } from "./format";

const PORTRAIT_PX = 718;   // A4 portrait minus 10 mm margins, at 96 dpi
const LANDSCAPE_PX = 1046; // A4 landscape minus 10 mm margins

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
    const needP = reach(PORTRAIT_PX);
    const needL = reach(LANDSCAPE_PX);
    html.classList.remove("pf-measure"); html.style.removeProperty("--pf-w"); probe.remove();
    const fit = (need: number, avail: number) => need > avail + 2 ? Math.max(0.3, avail / need) : 1;
    const zP = fit(needP, PORTRAIT_PX), zL = fit(needL, LANDSCAPE_PX);
    // suggested orientation (only a hint for the user / tests): landscape when the page doesn't fit portrait
    const landscape = needP > PORTRAIT_PX + 2;
    const zoom = landscape ? zL : zP;
    style = document.createElement("style");
    style.id = "print-fit";
    style.textContent = `@page{margin:10mm}
      @media print and (orientation: portrait){main.print-area{zoom:${zP.toFixed(3)}}}
      @media print and (orientation: landscape){main.print-area{zoom:${zL.toFixed(3)}}}
      ${pageFooterCss([document.documentElement.dataset.company, area.querySelector<HTMLElement>("[data-print-title]")?.dataset.printTitle || area.querySelector("h1")?.textContent?.trim()].filter(Boolean).join(" · "))}`;
    document.head.appendChild(style);
    document.documentElement.dataset.printZoomPortrait = zP.toFixed(3);
    document.documentElement.dataset.printZoomLandscape = zL.toFixed(3);
    document.documentElement.dataset.printZoom = zoom.toFixed(3);
    document.documentElement.dataset.printOrientation = landscape ? "landscape" : "portrait";
  };
  const after = () => { style?.remove(); style = null; };
  window.addEventListener("beforeprint", before);
  window.addEventListener("afterprint", after);
  return { before, after };
}
