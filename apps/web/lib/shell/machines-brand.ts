import { MACHINES_PRODUCT_NAME } from "@fx/features/src/surfaces";

/** D#6: the icon of the machines profile, a data address so it needs no route of its own (the shell policy allows `img-src data:`). */
export const MACHINES_ICON =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#0b0f0c"/>' +
      '<path d="M7 9h18v12H7z" fill="none" stroke="#5cff8f" stroke-width="2"/><path d="M12 25h8" stroke="#5cff8f" stroke-width="2"/></svg>',
  );

/** The built workspace page under the machines profile's name and icon. The replaced texts are the shell's own; a test fails if one of them moves. */
export function machinesIndexHtml(html: string): string {
  return html
    .replace("<title>fulcrumaxe</title>", `<title>${MACHINES_PRODUCT_NAME}</title><link rel="icon" href="${MACHINES_ICON}">`)
    .replace(">fulcrumaxe cloud</span>", `>${MACHINES_PRODUCT_NAME}</span>`);
}
