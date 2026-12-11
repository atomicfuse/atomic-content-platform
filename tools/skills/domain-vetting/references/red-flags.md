# Red flags from real cases

Real domains the team vetted in late 2026, and what decided them. Use these to recognise the same patterns.

## Takeovers hidden in the history (AVOID)

- **Chinese gambling front.** The most common failure. Homepage title like "<brand>（中国）官方网站", "…有限公司", "…体育", "…娱乐", "万搏 / ManBetX", "博天堂", over a fake company template. Examples: tanggera.com (Filipino blog, then 万博 gambling 2018 and 2022), goldseasoncomplex.com (Vietnamese apartment project, then 万搏 2025), top7health.com, qdhtsc.com, raiseitnow.com (real fundraising site until 2021, Chinese betting 2023).
- **Southeast Asian slots.** "Slot Gacor", "JILI", "togel", "Macan288": photomonkee.com, fabulatore.com (Japanese music site for 12 years, then JILI slots in 2024).
- **Short takeovers Wayback misses.** loughowellodge.com looked like a clean Irish B&B in Wayback, but the last title Majestic saw was "PA捕鱼 - 官方网站" (Chinese fish-game gambling). Always read the Majestic title.
- **Hacked pharmacy pages.** germinategardens.com was a real UK garden site, but in 2022 it hosted about 60 pages like `/buy-synthroid-without-prescription/`. Homepage titles looked fine. Only the full URL scan caught it.
- **Hacked auto-generated spam.** dnmmagazine.com: real entertainment magazine, then thousands of random pages (`/advertising-and-xfsf/bc64a5-life-pharmacy-discount-code`, logins, cracks, replicas).
- **Japanese / Chinese adult or shop spam after a clean era.** rottenxmas.com (Christmas music blog, then Japanese shops and a Chinese porn title in 2025), roxyyarns.com (UK yarn shop, then ~850 pages of a Chinese video site).
- **Casino content on the domain.** gingersol.com (land-based casino pages 2012), sashaimasha.com (casino pages on a Russian magazine).

## Bad links (AVOID)

- **Scam / carding.** moneytransits.com: link texts "black market money transfer", "counterfeit notes available", "credit cards plus pin".
- **Casino link texts from link farms.** ferretcalendar.com: "casino en ligne", "machines à sous" from Chinese and expired domains.
- **Knock-off goods.** "cheap jordans", "michael kors", "burberry", "prada", "replica" link texts. holywinecellars.com: 83% of links from two hacked hosting networks with "prada" texts, placed the month it was registered.
- **Single-source TF.** mahjong9000.com had TF 27, all from one church site, while every other link came from Thai/Korean/Indonesian slot sites.

## Google flags (AVOID)

- philadelphiacityguide.com (TF 28, looked clean): Google Safe Browsing said "Some pages on this site are unsafe: try to trick visitors into sharing personal info or downloading software".
- ausouvenir.com (French restaurant): Safe Browsing status 2 (unsafe).

## Usually fine

- **Spam links pointing at a clean domain** (pharma or exam-dump link texts from other sites) when the domain's own pages were always clean: sugarlicks.com, sunsetfare.com. These can be disavowed.
- **A small closed business** whose own site went dark: lerabliere.com (Normandy B&B), justladycake.com (French cake designer). That's BUY with a note, but never present the new site as that business.
- **Parking pages** ("domain for sale", Bodis/ParkingCrew landers with `?lgky=`, `ww35.` subdomains) between owners.
- **`wp-login.php`, shop logins, product pages** that contain words like "adult" (cat food for adult cats) or "sexy" (a maternity bra post).

## Not a red flag, but not a fit

- grandsamis.com: a clean California winery site, but TF 8 and a real winery name (alcohol).
- Names of a business that is still trading under that name (queenbeachhotel.com, a real hotel in Alanya).
- Persian, Japanese or French links: the age and clean history help, but the links don't match an English site's readers. BUY with a note at most.
