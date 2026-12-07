/** The golden prompt set: one-sentence requests every skill version must keep answering with a bundle that passes validation. Tests run them against a fake model only. */
export const GOLDEN_PROMPTS: readonly { id: string; request: string; mustContain: readonly string[] }[] = [
  { id: "landing", request: "A landing page for a small bakery with opening hours and a contact section.", mustContain: ["<h1", "<style", "lang="] },
  { id: "counter", request: "A tap counter app with a reset button that remembers the number.", mustContain: ["<button", "<script", "localStorage"] },
  { id: "todo", request: "A to-do list where I can add, tick off and remove items.", mustContain: ["<form", "<script", "<label"] },
];

/** The golden edit set: one-sentence change requests, one per golden page (same ids as `GOLDEN_PROMPTS`). Tests run them against a fake model only, and the saved page must differ from the old one only where the request names. */
export const GOLDEN_EDIT_REQUESTS: readonly { id: string; request: string }[] = [
  { id: "landing", request: 'Change the main heading to "Fresh bread daily".' },
  { id: "counter", request: "Make the plus button add 5 instead of 1." },
  { id: "todo", request: "Add a short hint line under the page title that says Press Enter to add." },
];
