/**
 * How many times one recipient's request may be handed on. A signer change
 * mails an address the sender did not choose, so it is bounded.
 */
export const MAX_SIGNER_CHANGES: number = 5;
