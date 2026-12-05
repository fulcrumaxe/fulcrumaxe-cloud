/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { legalDetails } from "../../lib/legal";
import { LegalPage } from "../_legal/LegalPage";

export const dynamic = "force-dynamic";
export const metadata = { title: "Privacy Policy" };

export default function PrivacyPage() {
  const d = legalDetails();
  return (
    <LegalPage title="Privacy Policy" updated="5 December 2026">
      <h2>1. Who is responsible</h2>
      <p>
        {d.entityName}, {d.postalAddress}, runs the Forge service and decides how the data described here is used.
      </p>

      <h2>2. What we collect</h2>
      <ul>
        <li>Your GitHub identity (login, id, and the email GitHub gives us) when you sign in.</li>
        <li>The repositories you connect, and what agents do in them: runs, plans, proposals, reviews and the events your engine reports.</li>
        <li>Account and billing state: plan, subscription status, usage and budgets. Card details are held by Stripe, never by us.</li>
        <li>
          Credentials you connect (model keys, a Hetzner token). They are stored encrypted and used only to act for you; screens show only
          the last few characters.
        </li>
        <li>Technical and error records: error classes and request details needed to keep the service working.</li>
      </ul>

      <h2>3. Who else receives data</h2>
      <p>We use these providers to run the service. Each gets only what its role needs.</p>
      <ul>
        <li>GitHub: sign-in, and read and write access to the repositories you connect through our GitHub App.</li>
        <li>Stripe: payment, subscriptions and invoices (your email, plan and payment details).</li>
        <li>
          Anthropic: model requests made by agents that use Claude, which can include code and text from your repositories. They run under
          your own Claude subscription or API key, and your terms with Anthropic apply to that use.
        </li>
        <li>
          OpenAI: model requests made by agents that use Codex or another OpenAI model, which can include code and text from your
          repositories. They run under your own OpenAI key, access token or ChatGPT plan, and your terms with OpenAI apply to that use.
        </li>
        <li>
          Vercel: hosts the web app and the sandboxes agents run in, and routes model calls you make with a Vercel AI Gateway key to the
          model provider you chose.
        </li>
        <li>Neon: our database provider, where the data in section 2 is stored.</li>
        <li>Hetzner: servers rented in your Hetzner project, through the token you connect.</li>
        <li>Resend: sends notification email to you about decisions waiting for you.</li>
      </ul>
      <p>We do not sell your data.</p>

      <h2>4. No training on your code</h2>
      <p>
        We do not use your code or content to train AI models, and we do not sell or give it to anyone to train theirs. When agents work,
        your code and prompts go to the model provider whose subscription or key you connected, under your account with that provider.
        Whether that provider may use them to improve its models is set by your agreement and settings with that provider, not by us, so
        check them there. Visual QA calls through the Vercel AI Gateway ask for providers that do not train on the request, and are
        refused if none is available.
      </p>

      <h2>5. How long we keep it</h2>
      <p>
        While your subscription is active we keep your data so the service works. Engine events are deleted 30 days after we receive them,
        error records 30 days after the error was last seen, and finished plan drafts 30 days after they are finalised. If your
        subscription ends or lapses, your repositories, runs and settings stay saved for at least 30 days so you can come back to them. You
        can ask us to delete them sooner, or at any time after that, using the support link in the product. Billing records may be kept
        longer where the law requires it.
      </p>

      <h2>6. Your rights</h2>
      <p>
        Depending on where you live, you may ask for access to, correction of, or deletion of your data, and object to some uses. Ask through
        the support link in the product; we will answer within the time the law sets. You can also complain to your data protection authority.
      </p>

      <h2>7. Security</h2>
      <p>Data is encrypted in transit, accounts are isolated from each other in the database, and stored credentials are encrypted at rest.</p>

      <h2>8. Changes</h2>
      <p>If we change this policy we will post the new version here with a new date and tell account owners about material changes.</p>

      <h2>9. Contact</h2>
      <p>
        {d.entityName}, {d.postalAddress}. See also the <a href="/terms">Terms of Service</a>.
      </p>
    </LegalPage>
  );
}
