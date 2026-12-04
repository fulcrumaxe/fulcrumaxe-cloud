import { notFound } from "next/navigation";
import { refuseEnvWithoutSurface } from "../../../lib/surfaces/routeGates";

/**
 * D#893: the page answers only while the `sitekit` surface is on for the environment (nobody signs in to a landing page, so there is no account to ask); otherwise it is the
 * ordinary 404 page. It reads the stored state, so it cannot be prerendered at build time.
 */
export const dynamic = "force-dynamic";

export default async function SiteKitHomePage() {
  if ((await refuseEnvWithoutSurface({ surface: "sitekit" })) !== null) notFound();
  return (
    <main>
      <h1>fulcrumaxe site kit</h1>
      <p>Site-kit product skeleton. Real routing lands in a later task.</p>
    </main>
  );
}
