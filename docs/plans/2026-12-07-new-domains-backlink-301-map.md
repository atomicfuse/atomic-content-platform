# Backlink 301 map — new domains (2026-12-07)

**Date:** 2026-12-07
**Source:** Majestic Site Explorer → Pages (Historic index) for the 10 sites created on 2026-12-06. Every old URL that has at least one referring domain.
**Review list:** `docs/test-results/2026-12-07-new-domains-backlinks/backlink-redirect-map.csv` (the same 166 redirects, with match quality, what the old page was, and its referring-domain count).
**Cloudflare Bulk Redirects upload files:** `docs/plans/2026-12-07-new-domains-backlink-redirects-cloudflare.csv` (213 lines, no header) and `docs/plans/2026-12-07-new-domains-backlink-redirects-cloudflare-comma-paths.csv` (90 lines: graffitipink shop URLs whose paths contain commas, so the fields are quoted). Same columns as the 2026-12-01 file: source (no scheme), target, 301, preserve query string FALSE, include subdomains TRUE (covers `www.`), subpath matching FALSE, preserve path suffix FALSE. Every path appears with and without its trailing slash; paths ending in a file name (`.htm`, `.php`, `.html`) appear once.
**Same format as** `docs/plans/2026-12-01-backlink-301-map.md`: `from` is the old path exactly as Majestic recorded it. Match it with and without a trailing slash, on both `www.` and the bare host. `to` is the path on the same host.

## Scope

**166 redirects across 8 sites.** On 2026-12-07 every `from` returned 404 and every `to` returned 200.

| Site | Redirects | What the old site was |
|---|---|---|
| graffitipink.com | 75 | Lingerie, swimwear and jewelry shop (product pages → our fashion/jewelry articles) |
| sugarlicks.com | 29 | NZ music label / artist agency (no music topic on a sweets site → homepage) |
| newcarinv.com | 28 | Dealer inventory software + 2012–13 blog (blog posts → car articles, company pages → /about, /terms or homepage) |
| herbalexplorations.com | 14 | Ethnobotanical shop (neutral pages only, see below) |
| geektones.com | 13 | Geek ringtones site (→ homepage) |
| soapboxclub.com | 4 | French music club |
| thehauntedcannery.com | 2 | Haunted-house attraction |
| soundmana.com | 1 | Sound-healing program (`/about` already exists on our site) |
| starfellows.com | 0 | See below |
| holywinecellars.com | 0 | Majestic has no backlinked pages besides the homepage |

| Match quality | Count |
|---|---|
| close topic | 20 |
| general topic | 52 |
| site page (/about, /contact, /terms, /privacy) | 15 |
| homepage | 79 |

## Left as 404 on purpose

- **starfellows.com:** all ~1,500 backlinked URLs are hacked spam doorway pages from a previous owner (random folders like `/vmhq2fc6wcxre2a/…php`, Indonesian keyword pages, some with sexual-violence titles). Redirecting them would pass spam links to our site. Keep them 404 (or 410).
- **herbalexplorations.com:** the old shop sold psychoactive plants. These pages stay 404: `/ayahuasca.htm`, `/blue_lotus.htm`, `/salvia_divinorum.htm`, `/kanna.htm`, `/mapacho.htm`, `/chacruna.htm`, `/chaliponga.htm`, `/dream_herb.htm`, `/wild_dagga.htm`, `/marahuanilla.htm`, `/amanita`, `/mimosa_hostilis.htm`, `/peruvian_torch_cactus.htm`, `/ethnobotanical`, `/products/sampler_packs.htm`.
- Image/asset URLs, query-string URLs, session-id URLs (`/sid,…`) and junk (`/gm.ipaddress.com`).

## Redirects (301)

```json
[
  {
    "host": "soundmana.com",
    "from": "/program-details",
    "to": "/natick-free-sound-healing-pilates-yoga-classes-december"
  },
  {
    "host": "sugarlicks.com",
    "from": "/blog",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/homeNew.html",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/SevaHiFi",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/sevahifi",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/BrotherJ",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/brotherj",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/natrose",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/OneMillionDollars",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/onemilliondollars",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/Solephonic",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/solephonic",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/artist-agency/mara-tk/",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/saccie",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/Ekadek",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/ekadek",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/GhostTones",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/ghosttones",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/TheNabatean",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/thenabatean",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/artist-agency/seva-hifi/",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/cultural-projects/poropitiprophet/",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/VariousArtists",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/variousartists",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/node/27",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/taxonomy/term/20",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/taxonomy/term/3",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/artists",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/taxonomy/term/13",
    "to": "/"
  },
  {
    "host": "sugarlicks.com",
    "from": "/taxonomy/term/12/0",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/2013/05/16/atlanta-area-dealerships-suffer-from-hail-damage/",
    "to": "/car-cover-paint-care-tips"
  },
  {
    "host": "newcarinv.com",
    "from": "/2013/09/05/hot-august-sales-lead-to-inventory-shortages/",
    "to": "/used-hemi-charger-vs-new-toyota-corolla"
  },
  {
    "host": "newcarinv.com",
    "from": "/2013/05/16/buick-encore-among-fastest-selling-vehicles-in-industry/",
    "to": "/four-cylinder-cars-more-horsepower-than-mustang-ecoboost"
  },
  {
    "host": "newcarinv.com",
    "from": "/2012/09/17/2012-2013-sierra-silverado-inventory-stress/",
    "to": "/bmw-xm-pickup-truck-cgi-concept"
  },
  {
    "host": "newcarinv.com",
    "from": "/2012/11/05/hurricane-update-post-sandy-inventory-needs-rising/",
    "to": "/reviving-a-car-parked-for-15-years"
  },
  {
    "host": "newcarinv.com",
    "from": "/faq",
    "to": "/about"
  },
  {
    "host": "newcarinv.com",
    "from": "/legal",
    "to": "/terms"
  },
  {
    "host": "newcarinv.com",
    "from": "/compliance",
    "to": "/terms"
  },
  {
    "host": "newcarinv.com",
    "from": "/about/what-is-nci",
    "to": "/about"
  },
  {
    "host": "newcarinv.com",
    "from": "/about/management",
    "to": "/about"
  },
  {
    "host": "newcarinv.com",
    "from": "/about/founders-guild",
    "to": "/about"
  },
  {
    "host": "newcarinv.com",
    "from": "/about/vision-mission",
    "to": "/about"
  },
  {
    "host": "newcarinv.com",
    "from": "/products",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/advantages",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/advantages-2",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/comparisons",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/description",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/industry-intel",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/subscription",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/subscription/pricing",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/subscription/founders-guild",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/subscription/network-status",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/dealer-interface",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/inventory-solutions",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/inventory-solutions/network",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/inventory-solutions/why-nci",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/inventory-solutions/aged-inventory",
    "to": "/"
  },
  {
    "host": "newcarinv.com",
    "from": "/inventory-solutions/locate-inventory",
    "to": "/"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/826_wendy_glez_blanc_white_bikini_knickers",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/325_cotton_candy_by_graffiti_pink__pink__romper/cpath,5_3_14",
    "to": "/velvet-silk-duster-coat-party-pajamas"
  },
  {
    "host": "graffitipink.com",
    "from": "/info.php/article,21",
    "to": "/"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/827_wendy_glez_blanc_triangle_cami",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/427_graffiti_pink__handprint__black_boyshort",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/555_pfiff__portrait_of_a_lady__white_lotus_tanga_panty",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/index.php/cpath,80",
    "to": "/"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/628_erika_pena_purple_pez_necklace/cpath,4",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/838_cosabella__samantha__pearl_bra/cpath,5/back,manufacturer",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/309_erika_pena_sol_mini_beads_earrings_gold",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/checkout.php",
    "to": "/"
  },
  {
    "host": "graffitipink.com",
    "from": "/info.php/article,trend_watch_looks",
    "to": "/heirloom-florals-winter-fashion-trend"
  },
  {
    "host": "graffitipink.com",
    "from": "/info.php/article,25_landing__customer_service",
    "to": "/contact"
  },
  {
    "host": "graffitipink.com",
    "from": "/index.php",
    "to": "/"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/626_erika_pena_audrie_ring",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/669_graffiti_pink__purple__spotted_gift_set",
    "to": "/"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/388_erika_pena_stella_earrings",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/110_hanky_panky_3_pack_thong_gift_box/cpath,5/back,manufacturer",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/426_erika_pena_sol_mini_beads_earrings_silver/cpath,4",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/index/cpath,5_3_12",
    "to": "/"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/630_erika_pena_stefy_earrings/cpath,4",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/776_nap_turquoise_polka_dot_boy_shorts",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/557_pfiff__portrait_of_a_lady__elderberry_cream_thong",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/718_graffiti_pink_collection__pink__spotted_thong/cpath,38",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/424_erika_pena_jules_and_stella_necklace_gold_purple/cpath,5_4_68",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/306_erika_pena_penelope_necklace/cpath,4",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/index.php/cpath,5/filter,22",
    "to": "/"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/643_erika_pena_blue_pez_necklace",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/index.php/cpath,5/filter,57",
    "to": "/"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/650_free_people_pink_tibetan_boycut_undies",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/554_pfiff__portrait_of_a_lady__white_lotus_full_coverage_bra",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/653_free_people_pink_tibetan_cami/cpath,5/back,manufacturer",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/556_pfiff__portrait_of_a_lady__elderberry_cream_wireless_bralett/cpath,5/back,manufacturer",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/627_erika_pena_katy_earrings/cpath,4",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/625_erika_pena_audrie_bracelet/cpath,4",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/642_erika_pena_black_juana_earrings/cpath,4",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/301_erika_pena_cecilia_long_necklace/cpath,4",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/308_erika_pena_dona_paquita_y_pamola_necklace",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/607_free_people_ivory_deer_thermal_pants/cpath,5_82",
    "to": "/velvet-silk-duster-coat-party-pajamas"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/44_state_of_undress_colette_fig_top/cpath,5/back,manufacturer",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/425_erika_pena_jules_and_stella_necklace_gold_brown",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/599_free_people_green_flannel_floral_baby_doll_set/cpath,5_82",
    "to": "/velvet-silk-duster-coat-party-pajamas"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/608_free_people_ivory_deer_knit_thermal_henley_slip/cpath,5_82",
    "to": "/velvet-silk-duster-coat-party-pajamas"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/43_state_of_undress_isabella_fig_knotted_knicker/cpath,5/back,manufacturer",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/index/cpath,4_68",
    "to": "/"
  },
  {
    "host": "graffitipink.com",
    "from": "/products/296_third_floor_garden_dress",
    "to": "/heirloom-florals-winter-fashion-trend"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/741_nap_navy_boyshort/cpath,82",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/678_graffiti_pink_collection_white_onepiece/cpath,5/back,manufacturer",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/679_graffiti_pink_collection_black_onepiece/cpath,5/back,manufacturer",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/676_graffiti_pink_collection_purple_onepiece/cpath,5/back,manufacturer",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/829_graffiti_pink_collection__pink__onepiece/cpath,5/back,manufacturer",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/835_cosabella__charlotte__bamboo_bikini/cpath,5/back,manufacturer",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/836_cosabella__charlotte__bamboo_camisole/cpath,5/back,manufacturer",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/index.php/cpath,5/filter,33",
    "to": "/"
  },
  {
    "host": "graffitipink.com",
    "from": "/index.php/cpath,5/filter,36",
    "to": "/"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/795_vix_batik_tie_caftan",
    "to": "/velvet-silk-duster-coat-party-pajamas"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/125_hanky_panky_low_rise_thong",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/389_erika_pena_serena_necklace_silver",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/148_hanky_panky_signature_lace_bralette",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/303_erika_pena__diamond__juana_earrings/cpath,4",
    "to": "/bold-colorful-winter-jewelry-trends-holiday-parties"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php",
    "to": "/"
  },
  {
    "host": "graffitipink.com",
    "from": "/index.php/cpath,5/filter,32",
    "to": "/"
  },
  {
    "host": "graffitipink.com",
    "from": "/products/452_honeydew_lace_ruffle_rumba_bralette_green_aqua",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/info.php/article,trend_watch_basics",
    "to": "/heirloom-florals-winter-fashion-trend"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/778_nap_black_polka_dot_bralette",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/381_third_floor_splendid_bra_yellow",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/42_state_of_undress_bianca_fig_thong",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/779_nap_turquoise_polka_dot_bralette",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/380_third_floor_splendid_thong_yellow",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/646_hollywood_fashion_tape/cpath,5/back,manufacturer",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/381_third_floor_splendid_bra_yellow/cpath,5_80",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/511_cosabella_celine_red_zebra_hot_pant",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/152_hollywood_behind_the_seams/cpath,5/back,manufacturer",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/679_graffiti_pink_collection_black_onepiece/cpath,38",
    "to": "/innerwear-as-outerwear-2027-trend-styling-tips"
  },
  {
    "host": "graffitipink.com",
    "from": "/products.php/45_state_of_undress_celeste_fig_eyemask/cpath,5/back,manufacturer",
    "to": "/velvet-silk-duster-coat-party-pajamas"
  },
  {
    "host": "herbalexplorations.com",
    "from": "/FAQ.htm",
    "to": "/about"
  },
  {
    "host": "herbalexplorations.com",
    "from": "/links.htm",
    "to": "/"
  },
  {
    "host": "herbalexplorations.com",
    "from": "/news.htm",
    "to": "/"
  },
  {
    "host": "herbalexplorations.com",
    "from": "/prints.htm",
    "to": "/"
  },
  {
    "host": "herbalexplorations.com",
    "from": "/contactinfo.htm",
    "to": "/contact"
  },
  {
    "host": "herbalexplorations.com",
    "from": "/privacy.htm",
    "to": "/privacy"
  },
  {
    "host": "herbalexplorations.com",
    "from": "/security.htm",
    "to": "/privacy"
  },
  {
    "host": "herbalexplorations.com",
    "from": "/shipinfo.htm",
    "to": "/"
  },
  {
    "host": "herbalexplorations.com",
    "from": "/products.htm",
    "to": "/"
  },
  {
    "host": "herbalexplorations.com",
    "from": "/incense.html",
    "to": "/friendsgiving-hosting-ideas-herbs-candles-tea"
  },
  {
    "host": "herbalexplorations.com",
    "from": "/incense.htm",
    "to": "/friendsgiving-hosting-ideas-herbs-candles-tea"
  },
  {
    "host": "herbalexplorations.com",
    "from": "/incense1.htm",
    "to": "/friendsgiving-hosting-ideas-herbs-candles-tea"
  },
  {
    "host": "herbalexplorations.com",
    "from": "/incense2.htm",
    "to": "/friendsgiving-hosting-ideas-herbs-candles-tea"
  },
  {
    "host": "herbalexplorations.com",
    "from": "/incense3.htm",
    "to": "/friendsgiving-hosting-ideas-herbs-candles-tea"
  },
  {
    "host": "thehauntedcannery.com",
    "from": "/index.htm",
    "to": "/"
  },
  {
    "host": "thehauntedcannery.com",
    "from": "/index.php/gallery",
    "to": "/"
  },
  {
    "host": "soapboxclub.com",
    "from": "/plan",
    "to": "/"
  },
  {
    "host": "soapboxclub.com",
    "from": "/contacts/ak54-crew",
    "to": "/contact"
  },
  {
    "host": "soapboxclub.com",
    "from": "/accueil",
    "to": "/"
  },
  {
    "host": "soapboxclub.com",
    "from": "/affiches/11-novembre",
    "to": "/"
  },
  {
    "host": "geektones.com",
    "from": "/gm",
    "to": "/"
  },
  {
    "host": "geektones.com",
    "from": "/gt",
    "to": "/"
  },
  {
    "host": "geektones.com",
    "from": "/gm/tm/techmas.htm",
    "to": "/"
  },
  {
    "host": "geektones.com",
    "from": "/gm/tm/alt_bluescreen.htm",
    "to": "/"
  },
  {
    "host": "geektones.com",
    "from": "/gm/tm/alt_bell.htm",
    "to": "/"
  },
  {
    "host": "geektones.com",
    "from": "/gm/btq",
    "to": "/"
  },
  {
    "host": "geektones.com",
    "from": "/gm/btq/index.htm",
    "to": "/"
  },
  {
    "host": "geektones.com",
    "from": "/gm/hist/index.htm",
    "to": "/"
  },
  {
    "host": "geektones.com",
    "from": "/gm/orig/origos.htm",
    "to": "/"
  },
  {
    "host": "geektones.com",
    "from": "/gm/orig/origgl.htm",
    "to": "/"
  },
  {
    "host": "geektones.com",
    "from": "/gm/orig/origpgm.htm",
    "to": "/"
  },
  {
    "host": "geektones.com",
    "from": "/gm/orig/origsupport.htm",
    "to": "/"
  },
  {
    "host": "geektones.com",
    "from": "/gm/alt/index.htm",
    "to": "/"
  }
]
```

## Worker notes

- Redirect only these exact paths. Every other unknown path keeps returning 404.
- Several old paths have folders, `.htm`/`.php` suffixes or commas (`/products.php/…/cpath,5`), so the lookup must key on the full path, as with the 2026-12-01 map.
- sugarlicks has some paths in two casings (`/SevaHiFi`, `/sevahifi`); both are listed.
