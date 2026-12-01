import { sha256Hex } from './keys.js';

/**
 * End-user licence agreement shown at first run (PLAN §14.3 layer 6, Q14). The text below is a
 * PLACEHOLDER for the product owner's lawyer: it must not be relied on until a Ugandan IP lawyer
 * has reviewed and replaced it. Bump `EULA_VERSION` whenever the text changes: every device then
 * asks again, and each acceptance is recorded as an `eula.accepted` op (version + text hash).
 */
export const EULA_VERSION = '0.1-draft';

export const EULA_DRAFT_MARKER = '[DRAFT — LEGAL REVIEW REQUIRED]';

export const EULA_TEXT = `${EULA_DRAFT_MARKER}

END-USER LICENCE AGREEMENT (placeholder text)

1. Licence. You are granted a non-exclusive, non-transferable licence to use this software for
   the one legal entity and the listed premises named in your signed licence file.
2. No resale. You may not resell, sublicense, rent, lend or transfer the software or your
   licence, or let anyone else run it as their own.
3. No reverse engineering. You may not copy, decompile, reverse engineer or remove licence
   checks, attribution or watermarks, except where the law allows it.
4. Your data. Your pharmacy data and branding remain yours. Exporting your data is always
   available, whatever the state of your licence.
5. Updates. Updates and content packs are available while your maintenance or subscription is
   current. The version you have installed keeps working.
6. Audit and termination. The licensor may verify your use of the software. The licence ends if
   you breach these terms.
7. Governing law. The laws of Uganda.

${EULA_DRAFT_MARKER}
`;

export function eulaTextHash(text: string = EULA_TEXT): string {
  return `sha256:${sha256Hex(text)}`;
}
