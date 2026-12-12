/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { PUBLISHER_TERMS_PATH } from "@fx/app-manifest";
import { NO_REFUNDS_STATEMENT } from "@fx/billing";
import { legalDetails } from "../../lib/legal";
import { LegalPage } from "../_legal/LegalPage";

// The details come from settings read per request, so the page is not prerendered at build time.
export const dynamic = "force-dynamic";
export const metadata = { title: "Terms of Service" };

export default function TermsPage() {
  const d = legalDetails();
  return (
    <LegalPage title="Terms of Service" updated="12 December 2026">
      <h2>1. Who we are</h2>
      <p>
        These terms are between you and {d.entityName}, {d.postalAddress} (&quot;we&quot;, &quot;us&quot;). They cover your use of the Forge
        service (&quot;the service&quot;). If you use it for an organisation, you confirm you may accept these terms for it.
      </p>

      <h2>2. What the service is</h2>
      <p>
        The service runs software agents against your GitHub repositories, on machines you connect or rent, and shows you their work so you can
        review and approve it. Agents can make mistakes: you are responsible for reviewing what they propose before it is merged or deployed.
      </p>
      <p>
        If you submit an app to the Forge app marketplace, our <a href={PUBLISHER_TERMS_PATH}>Publisher Terms</a> also apply.
      </p>

      <h2>3. Your account</h2>
      <p>
        You sign in with GitHub. Keep your account secure and tell us if you think someone else has used it. You are responsible for what is
        done under your account, including by agents you start and by people you invite.
      </p>

      <h2>4. Subscription, renewal and no refunds</h2>
      <p>
        Plans are billed monthly in advance through Stripe and renew automatically each month until you cancel. Prices are shown before you
        pay. You can cancel or change plan from the billing portal.
      </p>
      <p>{NO_REFUNDS_STATEMENT}</p>
      <p>
        If a payment fails you have a 7-day grace period; after that the subscription is suspended and agents stop until payment is fixed. If
        a subscription ends, your repositories, runs and settings stay saved for at least 30 days, so you can subscribe again without
        losing them. You can ask us to delete them at any time through the support link in the product (see our{" "}
        <a href="/privacy">Privacy Policy</a>).
      </p>

      <h2>5. Your content and your code</h2>
      <p>
        You keep all rights in your code and other content. You give us only the permission needed to run the service for you: to read and
        write the repositories you connect, to store your data, and to send it to the providers described in our Privacy Policy. We do not use
        your code or content to train AI models. What a model provider may do with requests made on your own subscription or key is
        governed by your terms with that provider (see our <a href="/privacy">Privacy Policy</a>).
      </p>

      <h2>6. Acceptable use</h2>
      <p>
        Do not use the service to break the law or someone else&apos;s rights; to attack, probe or overload the service or other systems; to
        distribute malware; to get around limits, budgets or security controls; or to resell the service without our written agreement. You
        must also follow the terms of GitHub, Anthropic, Hetzner and any other provider whose account or key you connect.
      </p>

      <h2>7. Your own accounts, keys and servers</h2>
      <p>
        Model keys, Claude subscriptions and cloud tokens you connect remain yours. Usage on them is billed by those providers to you, not by
        us. Servers rented with your Hetzner token are in your Hetzner project and are billed to you by Hetzner.
      </p>

      <h2>8. Availability and changes to the service</h2>
      <p>
        We work to keep the service running but do not promise it will be uninterrupted or error-free. We may change or remove features; if we
        remove something you pay for, we will tell you.
      </p>

      <h2>9. Liability</h2>
      <p>
        The service is provided &quot;as is&quot;. To the extent the law allows, we are not liable for indirect or consequential loss, lost
        profit or lost data, or for anything an agent does that you approved or did not review. Our total liability for any claim is limited
        to the amount you paid us in the 12 months before it arose. Nothing here limits liability that cannot be limited by law, including
        for death or personal injury caused by negligence or for fraud.
      </p>

      <h2>10. Termination</h2>
      <p>
        You can cancel at any time; it takes effect at the end of the paid period. We may suspend or end your account if you break these terms
        or put the service or others at risk, and we will say why where we can. Sections that by their nature should survive, such as
        liability and governing law, do.
      </p>

      <h2>11. Changes to these terms</h2>
      <p>
        We may update these terms. We will post the new version here with a new date and, for a material change, tell account owners by email
        or in the product before it applies. Continuing to use the service after that means you accept the new terms.
      </p>

      <h2>12. Governing law and disputes</h2>
      <p>
        These terms are governed by {d.governingLaw}. Disputes are for {d.jurisdiction}. Rights you have as a consumer under the law where you
        live are not affected.
      </p>

      <h2>13. Contact</h2>
      <p>
        {d.entityName}, {d.postalAddress}.
      </p>
    </LegalPage>
  );
}
