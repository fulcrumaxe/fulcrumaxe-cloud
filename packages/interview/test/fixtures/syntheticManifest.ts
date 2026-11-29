import type { FinishManifest } from '../../src/index.js';

/** A made-up template for the tests. Its words are invented here and are not any real template's: the real ones reach the API only through the deploy-time bundle. */
export const synthetic: FinishManifest = {
  id: 'prd',
  version: '1',
  title: 'Product requirements',
  sections: [
    { id: 'alpha', heading: 'Alpha heading', required: true, questions: [{ id: 'alpha_one', prompt: 'First alpha prompt?', why: 'Alpha one is asked so the plan has a goal.', max_bytes: 4096 }, { id: 'alpha_two', prompt: 'Second alpha prompt?', max_bytes: 4096 }] },
    { id: 'beta', heading: 'Beta heading', required: true, questions: [{ id: 'beta_one', prompt: 'Beta prompt?', why: 'Beta explains itself.', max_bytes: 4096 }] },
    { id: 'gamma', heading: 'Gamma heading', required: false, questions: [{ id: 'gamma_one', prompt: 'Gamma prompt?', max_bytes: 4096 }] },
  ],
};
export const lookup = (id: string, version: string) => (id === synthetic.id && version === synthetic.version ? synthetic : undefined);
