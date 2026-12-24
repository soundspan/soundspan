/**
 * Finds a label that names a clean version anywhere in a song title. The search
 * page uses the same rule. A guest such as Clean Bandit is no label.
 */
export const CLEAN_LABEL =
    /(?:[([,]|\s-)\s*clean(?=\s*(?:$|[)\],-]|version|edit|re-?master))|\bclean(?: version\b|\s*[)\]])/i;
