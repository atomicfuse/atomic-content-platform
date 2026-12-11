/**
 * Red-flag patterns from the domain-vetting skill: `scripts/vet_domains.py`
 * (the `url*`, `cjk` and `titleRed` patterns, kept as in the script) and
 * `references/red-flags.md` (the named groups used for Majestic titles).
 * None of them is global (`g`), so `.test()` has no state.
 */

/** Hacked "buy drug X" pages and knock-off goods slugs in archived URLs (the script's DRUG_SLUGS). */
const URL_DRUG_OR_KNOCKOFF =
  /(without-(a-)?prescription|canadian-pharmacy|-online-pharmacy|buy-(generic|cheap|real)-|-price-per-pill|\d+mg|-pills?(-|\/|$)|cheap-(jordans?|nike|uggs?|louis|gucci|rolex|michael-kors|oakley|ray-?ban))/i;

/** Words in archived URLs that point to content the domain itself hosted (the script's BAD_WORDS). */
const URL_BAD_WORD =
  /(^|[^a-z])(porn\w*|xxx|sex\w*|nude|naked|escort\w*|hentai|viagra|cialis|pharmacy|casino\w*|slots?|poker|betting|gambl\w*|baccarat|togel|gacor|payday|loans?|paypal|webscr|keygen|crack|replica|onlyfans|dating|hookup|apk)([^a-z]|$)/i;

/** Chinese, Japanese (kana) and Korean characters (the script's CJK). */
const CJK = /[぀-ヿ一-鿿가-힯]/;

/** Homepage-title red flags (the script's TITLE_RED). */
const TITLE_RED =
  /(\b(casinos?|slots?|gacor|togel|bet|betting|poker|baccarat|porn\w*|sex|xxx|binance|jili\w*)\b|官网|官方|体育|娱乐|彩票|博|有限公司|电竞|币安)/i;

export const RED_FLAG_PATTERNS = {
  urlDrugOrKnockoff: URL_DRUG_OR_KNOCKOFF,
  urlBadWord: URL_BAD_WORD,
  cjk: CJK,
  titleRed: TITLE_RED,
  /** Hacked pharmacy slugs, e.g. /buy-synthroid-without-prescription/. */
  pharmaSlug: /(without-(a-)?prescription|canadian-pharmacy|-online-pharmacy|buy-(generic|cheap|real)-|-price-per-pill|\d+mg|-pills?(-|\/|$))/i,
  /** Knock-off goods: "cheap jordans", "michael kors", "burberry", "prada", "replica". */
  knockoffBrand:
    /(cheap[- ](jordans?|nike|uggs?|louis|gucci|rolex|michael[- ]kors|oakley|ray-?ban)|\b(michael[- ]kors|burberry|prada|replicas?)\b)/i,
  /** Chinese gambling-front words: 官方网站, 有限公司, 体育, 娱乐, 万博 / 万搏, 博天堂, 捕鱼 (fish games). Labels flagged link texts. */
  gamblingZh: /(官网|官方|体育|娱乐|彩票|博|有限公司|电竞|币安|捕鱼)/,
  /** English / French gambling words, including link texts like "casino en ligne", "machines à sous". */
  gamblingEn: /(\b(casinos?|betting|bet|poker|baccarat|roulette|blackjack|sportsbook|gambl\w*)\b|machines? à sous)/i,
  /** Southeast Asian slot spam: "Slot Gacor", "JILI", "togel", "Macan288". */
  slotTerm: /\b(slots?|gacor|togel|jili\w*|macan\d*|maxwin)\b/i,
  /** Adult content. Not "sexy": red-flags.md calls e.g. a "sexy nursing bra" post usually fine. */
  adult: /\b(porn\w*|xxx|sex|nude|naked|escorts?|hentai|onlyfans|hookup)\b/i,
  /** Thai script (a Thai title in Majestic is an AVOID, per the skill). */
  thai: /[฀-๿]/,
} as const;
