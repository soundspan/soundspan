/**
 * Finds "clean" in any label of a song title, but not as the name of a guest
 * such as Clean Bandit. The search page uses the same rule.
 */
export const CLEAN_LABEL =
    /(?:[([,]|\s-\s).*?(?<!(?:\bfeat|\bft|\bfeaturing|\bwith|\band|&|\bx)\.?\s+)\bclean\b(?!\s+bandit)/i;
