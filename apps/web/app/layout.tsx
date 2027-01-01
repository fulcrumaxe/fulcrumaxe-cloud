import type { ReactNode } from "react";
import { renderStylesheet, TOKEN_SETS } from "@fx/design";
import { Header, Footer } from "@fx/design/react";
import { deployProfile, MACHINES_PRODUCT_NAME } from "@fx/features/src/surfaces";
import { LEGAL_FOOTER_LINKS } from "../lib/legal";
import { MACHINES_ICON } from "../lib/shell/machines-brand";

// D#6: a machines deployment's pages carry its own name and icon.
const machines = deployProfile() === "machines";
const SITE_NAME = machines ? MACHINES_PRODUCT_NAME : "fulcrumaxe";

export const metadata = machines
  ? { title: MACHINES_PRODUCT_NAME, description: MACHINES_PRODUCT_NAME, icons: { icon: MACHINES_ICON } }
  : { title: "fulcrumaxe", description: "Hosted fulcrumaxe" };

// D#2 spec amendment (H24): apps/web's only styling is the shared design
// layer's stylesheet, inlined here rather than imported as a static asset
// so the same renderTokens()+base.css chain packages/sitekit-template uses
// is exercised identically — one source of style, two consumers.
const STYLESHEET = renderStylesheet(TOKEN_SETS.terminal);

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <style dangerouslySetInnerHTML={{ __html: STYLESHEET }} />
      </head>
      <body>
        <Header siteName={SITE_NAME} links={[]} />
        {children}
        <Footer creditText={SITE_NAME} links={LEGAL_FOOTER_LINKS} />
      </body>
    </html>
  );
}
