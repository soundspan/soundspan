/**
 * Finds a label that names a clean version anywhere in a song title. The search
 * page uses the same rule. A guest such as Clean Bandit is no label.
 */
export const CLEAN_LABEL =
    /(?:[([,]|\s-\s).*?\bclean(?=\s*(?:$|[)\],-]|\d|version|edit|re-?master|album|single|radio))/i;
