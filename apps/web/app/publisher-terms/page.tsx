/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { PUBLISHER_SUBMISSION_LIMITS as L, PUBLISHER_TERMS_EFFECTIVE_DATE, PUBLISHER_TERMS_VERSION } from "@fx/app-manifest";
import { legalDetails } from "../../lib/legal";
import { LegalPage } from "../_legal/LegalPage";

// The details come from settings read per request, so the page is not prerendered at build time.
export const dynamic = "force-dynamic";
export const metadata = { title: "Publisher Terms" };

export default function PublisherTermsPage() {
  const d = legalDetails();
  return (
    <LegalPage title="Publisher Terms" updated={PUBLISHER_TERMS_EFFECTIVE_DATE} version={PUBLISHER_TERMS_VERSION}>
      <h2>1. About these terms</h2>
      <p>
        These terms are between you and {d.entityName}, {d.postalAddress} (&quot;we&quot;, &quot;us&quot;). They apply when you submit an
        app to the Forge app marketplace (&quot;the marketplace&quot;) so that other accounts can install it. You accept them in the product
        before your first submission, and we record the version you accepted. They add to our <a href="/terms">Terms of Service</a> and{" "}
        <a href="/privacy">Privacy Policy</a>, which still apply; where they differ on publishing, these terms decide.
      </p>

      <h2>2. Who may publish</h2>
      <p>
        You need a Forge account on an active paid plan and a verified GitHub sign-in. If you publish for an organisation, you confirm you may
        accept these terms for it. Your verified name is shown to people who install your app. You are responsible for your app, its listing
        and everything it does, and for keeping your account secure: anyone who can sign in as you can submit versions under your name.
      </p>

      <h2>3. What you submit</h2>
      <p>
        A submission is one version of your app, read from your repository at a specific commit: its manifest, its front-end files and, if it
        has one, its backend bundle, together with the listing details and the web domains you declare as your own. The manifest must say
        truthfully which permissions the app asks for, which secrets it needs, and which network hosts its backend contacts. Nothing is
        installed on an installer&apos;s machine at install time, so the bundle must already contain everything it needs to run.
      </p>

      <h2>4. Automated checks</h2>
      <p>
        Every submission is checked automatically. The checks confirm the manifest is valid; list the packages bundled with the backend; flag
        install-time or other lifecycle scripts and native binaries; list the network hosts the backend declares; and flag any declared host
        that matches a domain you declared as your own. Passing the checks does not mean a version is
        approved.
      </p>

      <h2>5. Staff review</h2>
      <p>
        Every version, including every update, is reviewed by our staff before anyone else can install it. A change to permissions, network
        hosts or the backend gets a full review. We may approve, reject, or ask you to change a submission, and we may decline to list an app
        or remove a listing at our discretion; we will say why where we can. Approval means only that the version passed our review at the
        time. It is not an endorsement or a promise that the app is safe, and it does not move your responsibility for the app to us.
      </p>

      <h2>6. Submission limits</h2>
      <p>
        You may have at most {L.maxPendingSubmissions} submissions waiting for review at a time, and create at most {L.newListingsPerWindow}{" "}
        new listing in any rolling {L.newListingWindowDays} days, counted from your last new listing. You can withdraw a submission before it
        is reviewed. We may lower these limits, or pause all submissions, to keep review manageable.
      </p>

      <h2>7. Apps that can be listed</h2>
      <p>
        The marketplace accepts apps with no backend, and apps whose backend runs as a separate copy on each installer&apos;s own machine.
        Apps whose backend runs on a server you or anyone else operates for all installers, is deployed into a cloud account, or is hosted by
        us cannot be listed at present; such submissions are refused automatically. For the same reason, a backend may not send
        installers&apos; data to servers you run: review rejects declared hosts that belong to you, judged from your declared domains and
        the links in your listing. Marketplace apps run only on machines
        that meet our isolation rules, so an installer may need a suitable machine before they can install yours.
      </p>

      <h2>8. Your rights and the licence you give</h2>
      <p>
        You keep ownership of your app. You give us a worldwide, non-exclusive, royalty-free licence to store, copy, check, review, host and
        distribute each version you submit, and to show your listing details, name and images, for as long as the version is in the
        marketplace or installed, so that we can run the marketplace and deliver the app to installers. You also allow each installer to
        install and use the app inside Forge under any licence you state in your listing, or, if you state none, for their own use within
        Forge. You confirm you have every right needed for this, including under the licences of the packages you bundle.
      </p>

      <h2>9. What your app must not do</h2>
      <ul>
        <li>contain malware, or code that hides or disguises what it does;</li>
        <li>collect, keep or send any data beyond what its listing describes and its purpose needs;</li>
        <li>contact any network host it has not declared, or try to get around the sandbox, network rules, resource limits or permissions;</li>
        <li>pretend to be another app, person or company, or imitate Forge itself, including its dialogs and approval screens;</li>
        <li>ask for passwords, sign-ins, keys or payment details, except through the secret fields its manifest declares and only for that purpose;</li>
        <li>mine, send spam, attack other systems, or use an installer&apos;s machine or account for anything they have not agreed to;</li>
        <li>break the law or anyone else&apos;s rights, or carry a listing that is misleading about what the app does.</li>
      </ul>

      <h2>10. Installers&apos; data and privacy</h2>
      <p>
        Forge gives you no channel to the people who install your app: you do not receive their data, logs, secrets or machine details. You
        see how many installs your app has and which versions they run, nothing more, and you must not build your app to obtain more. The app
        may handle data only for the purpose its listing describes. If it sends personal data to any host it declares, your listing must say
        so, and you are responsible for that data and for meeting the privacy and data-protection laws that apply to it.
      </p>

      <h2>11. Secrets</h2>
      <p>
        Never put keys, tokens, passwords or other secrets in a bundle. If your app needs one, declare it in the manifest; the installer
        enters their own value, which is sealed and delivered only to their machine and is never shown to you. The app may use a secret only
        to reach the service it belongs to, and must not log it or send it anywhere else.
      </p>

      <h2>12. Security problems</h2>
      <p>
        If you learn of a vulnerability in your app, or that your account or repository may be compromised, tell us promptly through the
        support link in the product and fix it as soon as you can. We may take a listing down until it is fixed. If you find a vulnerability
        in Forge itself, report it to us the same way and give us a reasonable time to fix it before disclosing it. Do not test against other
        accounts, their installs or our service.
      </p>

      <h2>13. Updates</h2>
      <p>
        An update is a new version: it goes through the same checks and review, and changing any file makes it a new version. Installers are
        never updated automatically. Each installer sees what changed in permissions, network hosts and the backend, and chooses whether to
        approve the update; until they do, they keep running the version they approved. An update must not do anything beyond what its own
        manifest declares, and the app must not fetch or run code that was not part of the reviewed version.
      </p>

      <h2>14. Reports, takedown and suspension</h2>
      <p>
        Installers can report a listing. Reports never remove a listing by themselves; our staff decide. We may take down a listing or a
        version at any time if we believe it breaks these terms, puts installers or others at risk, or if the law requires it. A takedown
        stops the app for everyone who installed it, including its backend on their machines. We may also suspend you as a publisher, which
        takes down all your listings. We will say why where we can, but we may act first when there is a risk to installers. We may
        reinstate a listing; installers then choose whether to resume it.
      </p>

      <h2>15. Fees and payouts</h2>
      <p>
        There are none. Submitting and listing are free, apps cannot be sold in the marketplace, and we make no payments to publishers and
        take no share of anything. Your own Forge plan is billed as our Terms of Service describe. If we ever introduce paid apps or fees, we
        will publish a new version of these terms before they apply.
      </p>

      <h2>16. Your promises</h2>
      <p>
        You promise that you have the rights described in section 8, that your manifest and listing are accurate, and that your app follows
        these terms and the law.
      </p>

      <h2>17. Disclaimer</h2>
      <p>
        The marketplace is provided &quot;as is&quot;. We do not promise that it will be available, that any app will be listed or stay
        listed, or that review will catch every problem. We may change or close the marketplace; if we close it, we will tell publishers.
      </p>

      <h2>18. Liability</h2>
      <p>
        To the extent the law allows, we are not liable to you for indirect or consequential loss, lost profit or lost data, or for a
        rejection, takedown or suspension made in good faith under these terms. Our total liability to you under these terms is limited to
        the amount you paid us in the 12 months before the claim arose. Nothing here limits liability that cannot be limited by law.
      </p>

      <h2>19. Indemnity</h2>
      <p>
        You will defend and compensate us against claims by others, and the losses and reasonable costs that follow, to the extent they arise
        from your app, your listing, the data your app handles, or your breach of these terms.
      </p>

      <h2>20. Changes to these terms</h2>
      <p>
        Each version of these terms has its own id and effective date, shown at the top of this page. When we change them we post the new
        version here and tell publishers in the product or by email before it applies. You must accept the current version before you submit
        again. If you do not accept a change, you can withdraw your listings.
      </p>

      <h2>21. Ending</h2>
      <p>
        You can stop publishing at any time by withdrawing your pending submissions and asking us, through the support link, to remove your
        listings. We may end these terms for you if you break them or if your Forge account ends. A removed listing can no longer be
        installed. Sections that by their nature should survive, such as the licence for installed copies, liability, indemnity and governing
        law, do.
      </p>

      <h2>22. Governing law and disputes</h2>
      <p>
        These terms are governed by {d.governingLaw}. Disputes are for {d.jurisdiction}.
      </p>

      <h2>23. Contact</h2>
      <p>
        {d.entityName}, {d.postalAddress}. Reports, security issues and questions about these terms go through the support link in the
        product.
      </p>
    </LegalPage>
  );
}
