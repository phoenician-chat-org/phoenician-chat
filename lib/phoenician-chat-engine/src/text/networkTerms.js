export const NETWORK_TERMS = Object.freeze({
  simplex: Object.freeze({
    operators: 'SimpleX Chat Ltd and InFlux Technologies Limited (Flux)',
    address: 'https://github.com/simplex-chat/simplex-chat/blob/stable/PRIVACY.md',
  }),
});

export const TERMS_LINK_WORDS = 'Conditions of use';

export function networkTermsText({ label, operators }) {
  return `The ${label} servers this app uses are run by ${operators}, and their conditions of use apply.`;
}

export function networkTerms(id, label) {
  if (!Object.hasOwn(NETWORK_TERMS, id)) return null;
  const { operators, address } = NETWORK_TERMS[id];
  return { text: networkTermsText({ label, operators }), link: TERMS_LINK_WORDS, address };
}
