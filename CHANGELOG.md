# Changelog

## [1.3.0](https://github.com/smithadifd/hoard/compare/v1.2.0...v1.3.0) (2027-01-01)


### Features

* add an offline test mode with invented fixtures ([#587](https://github.com/smithadifd/hoard/issues/587)) ([275b553](https://github.com/smithadifd/hoard/commit/275b5534066173c7908df7ab8e7d9ff65910e13a))
* check the page queries after every deploy and require a named target ([#552](https://github.com/smithadifd/hoard/issues/552)) ([e5aad64](https://github.com/smithadifd/hoard/commit/e5aad649f3041f166c003ce7c40ad361f8675706))
* compare Steam reviewer hours with story length on the game page ([#541](https://github.com/smithadifd/hoard/issues/541)) ([5e71426](https://github.com/smithadifd/hoard/commit/5e71426634ffc24e1bcdc71de5f1bb38b5c709a5))
* keep the IsThereAnyDeal link each price was fetched with ([#568](https://github.com/smithadifd/hoard/issues/568)) ([73669f1](https://github.com/smithadifd/hoard/commit/73669f1fb4df30ddeadb6b1268ce9217f34318ea))
* leave prices of a replaced IsThereAnyDeal link out of lows and alerts ([#569](https://github.com/smithadifd/hoard/issues/569)) ([75ceace](https://github.com/smithadifd/hoard/commit/75ceace5cf4e7b8d6ec40e4228a3b840f30b7952))
* leave prices of a replaced link out of the remaining figures ([#576](https://github.com/smithadifd/hoard/issues/576)) ([a15e077](https://github.com/smithadifd/hoard/commit/a15e077743f39080b22b6fd39c6f62c1a56a6fc0))
* preview and switch older games to the Automatic basis ([#544](https://github.com/smithadifd/hoard/issues/544)) ([5d62cb7](https://github.com/smithadifd/hoard/commit/5d62cb76d78d6d1ba52ce6ccec16d96291a4b02f))
* say on the Price History Enrichment card what Run covers ([#571](https://github.com/smithadifd/hoard/issues/571)) ([8c34ab0](https://github.com/smithadifd/hoard/commit/8c34ab004e464f98a0c4f845f10c9f5a2b56158b))
* show hours that meet the value target before purchase ([#522](https://github.com/smithadifd/hoard/issues/522)) ([c4b6fb9](https://github.com/smithadifd/hoard/commit/c4b6fb93ab5520b4575093917092f4a502c9fb9d))
* show new low, repeat or tracking-since on every all-time-low surface ([#536](https://github.com/smithadifd/hoard/issues/536)) ([c098cb2](https://github.com/smithadifd/hoard/commit/c098cb2b2832aff5659fe6d9f0836ecea49816b2))
* show prices of an earlier IsThereAnyDeal entry muted in the price chart ([#574](https://github.com/smithadifd/hoard/issues/574)) ([a8bea2a](https://github.com/smithadifd/hoard/commit/a8bea2ac72eb98f5099ef7550e5e2378d7c88a4f))
* **ui:** open the game page with a full-width art banner ([#605](https://github.com/smithadifd/hoard/issues/605)) ([be2a249](https://github.com/smithadifd/hoard/commit/be2a249e5af0a78bc3625b21dae05e92b341e3ea))
* **ui:** price tag Wishlist card and purchase view ([#602](https://github.com/smithadifd/hoard/issues/602)) ([f0e7a4b](https://github.com/smithadifd/hoard/commit/f0e7a4b4c42895c1d600b1cd9cbd9bd2f4de2231))
* use Steam reviewer medians for new purchase estimates and keep existing choices ([#540](https://github.com/smithadifd/hoard/issues/540)) ([761723b](https://github.com/smithadifd/hoard/commit/761723b84d13448a1b703106a454e207029c6148))


### Bug Fixes

* account for every followed game in the daily price check ([#553](https://github.com/smithadifd/hoard/issues/553)) ([2347357](https://github.com/smithadifd/hoard/commit/23473570251215da3185d4dc58ce08117464c890))
* allow Steam wishlist re-additions after confirmed removal ([#586](https://github.com/smithadifd/hoard/issues/586)) ([9b77873](https://github.com/smithadifd/hoard/commit/9b778736c764f518886dec775707109fa75a0bf2))
* avoid new-low claims after an in-episode price rise ([#584](https://github.com/smithadifd/hoard/issues/584)) ([2c5841f](https://github.com/smithadifd/hoard/commit/2c5841f86fe383bf59d3e6eada82091070d4858c))
* **charts:** draw charts at once so early taps on iPhone are not lost ([#590](https://github.com/smithadifd/hoard/issues/590)) ([ea0d3cb](https://github.com/smithadifd/hoard/commit/ea0d3cb4fdc1d73e0d96b19212441edc9d8c0789))
* check for released games when nothing can be priced ([#561](https://github.com/smithadifd/hoard/issues/561)) ([2b6ed49](https://github.com/smithadifd/hoard/commit/2b6ed49486507b124288904d6e26d471482a13f2))
* check watchlisted games for release so they get priced ([#555](https://github.com/smithadifd/hoard/issues/555)) ([1645af7](https://github.com/smithadifd/hoard/commit/1645af71ff23b0331e400309838bf3208b537e57))
* do not alert on one failed IsThereAnyDeal lookup ([#578](https://github.com/smithadifd/hoard/issues/578)) ([46ac375](https://github.com/smithadifd/hoard/commit/46ac375aae67009db35beedf94c9fe91a6779291))
* end a page check worker when its parent is gone ([#563](https://github.com/smithadifd/hoard/issues/563)) ([3f7d13f](https://github.com/smithadifd/hoard/commit/3f7d13ff0a23303997a33a16af79c6da88b6de9f))
* end Steam requests whose response body stalls ([#566](https://github.com/smithadifd/hoard/issues/566)) ([2252aec](https://github.com/smithadifd/hoard/commit/2252aeca40fe375c1b0a69b352b5aee1e2a39784))
* fetch the price history after a game's price link was replaced ([#562](https://github.com/smithadifd/hoard/issues/562)) ([7adca24](https://github.com/smithadifd/hoard/commit/7adca24441a18e385486880bb0eb8b53a733b160))
* keep boxes and long titles on the older estimates screen in view ([#575](https://github.com/smithadifd/hoard/issues/575)) ([e814019](https://github.com/smithadifd/hoard/commit/e8140198c8b990658706333ebf6968db63178148))
* keep keyboard focus in place on the older estimates screen ([#558](https://github.com/smithadifd/hoard/issues/558)) ([5be9fca](https://github.com/smithadifd/hoard/commit/5be9fcaf94d1bccba64351bf03dad33265599110))
* **layout:** show the header and sidebar right after sign-in ([#591](https://github.com/smithadifd/hoard/issues/591)) ([c2bc3d6](https://github.com/smithadifd/hoard/commit/c2bc3d67b2c378425d90014bb053cb5a4745ee8b))
* leave no damaged file behind when a host backup fails ([#572](https://github.com/smithadifd/hoard/issues/572)) ([e88759f](https://github.com/smithadifd/hoard/commit/e88759f4981530e1811248c455bedc821e2d2ef8))
* let a deploy target given in the command win over .deploy.env ([#567](https://github.com/smithadifd/hoard/issues/567)) ([37c86bd](https://github.com/smithadifd/hoard/commit/37c86bdfc3ca5de46f1fa54811b4169ab2e1bec2))
* look up each game's latest and lowest price once per game ([#550](https://github.com/smithadifd/hoard/issues/550)) ([5ee999c](https://github.com/smithadifd/hoard/commit/5ee999c333b0c37034c9756e72c88ebff72dd247))
* pick each game's latest price once so the dashboard cannot hang the app ([#545](https://github.com/smithadifd/hoard/issues/545)) ([192d368](https://github.com/smithadifd/hoard/commit/192d368b218c4edab9f6520315e1e0e249ce0ba6))
* prevent touch text controls from triggering Safari zoom ([#592](https://github.com/smithadifd/hoard/issues/592)) ([6988cb1](https://github.com/smithadifd/hoard/commit/6988cb18a46f2cc42666396a815de7f55500f55b))
* **pwa:** do not reload the page when the phone reconnects ([#593](https://github.com/smithadifd/hoard/issues/593)) ([172f21c](https://github.com/smithadifd/hoard/commit/172f21c7017bc5195d441f3b481aa78187b42514))
* **pwa:** show a tap at once, add loading states and launch images ([#595](https://github.com/smithadifd/hoard/issues/595)) ([1299f0f](https://github.com/smithadifd/hoard/commit/1299f0f6df79b6f95f5b39512ebb48ad19bfa2ff))
* refresh library before wishlist and suggest local purchase dates ([#585](https://github.com/smithadifd/hoard/issues/585)) ([c9feb89](https://github.com/smithadifd/hoard/commit/c9feb891058c3c6e97592c861d5669c72f70638c))
* refuse a host backup without sqlite3 instead of copying the live file ([#565](https://github.com/smithadifd/hoard/issues/565)) ([b88e37a](https://github.com/smithadifd/hoard/commit/b88e37a2586ba4a811af7b63d619179a6f506676))
* rescore on the saved settings right after a scoring save ([#543](https://github.com/smithadifd/hoard/issues/543)) ([5e1129b](https://github.com/smithadifd/hoard/commit/5e1129b57adf9b42b407f6ff32424f8d74f396ff))
* restore into the production volume and clean up backup sidecars ([#518](https://github.com/smithadifd/hoard/issues/518)) ([d48be4a](https://github.com/smithadifd/hoard/commit/d48be4a1a5b006017560d0f69f9f07c7539f8284))
* say that Steam is not answering instead of "Game not found on Steam" ([#559](https://github.com/smithadifd/hoard/issues/559)) ([de0263d](https://github.com/smithadifd/hoard/commit/de0263d8140693f186692e265bd92bca1e966e8c))
* say what a price backfill really returned ([#554](https://github.com/smithadifd/hoard/issues/554)) ([9732f1a](https://github.com/smithadifd/hoard/commit/9732f1a075e9b98b29e2bc804eea6be3efd137b4))
* show a connection page for unreachable document navigations ([#582](https://github.com/smithadifd/hoard/issues/582)) ([5ec5689](https://github.com/smithadifd/hoard/commit/5ec5689b6938b40adeaa340675659658feb2d4bc))
* show fetched price history without reopening the game, and say why it is empty ([#549](https://github.com/smithadifd/hoard/issues/549)) ([ef049e8](https://github.com/smithadifd/hoard/commit/ef049e83c07ccbde6cc4366b74f0350598a93b44))
* show the cheapest store for a new low in the activity feed ([#556](https://github.com/smithadifd/hoard/issues/556)) ([36eb601](https://github.com/smithadifd/hoard/commit/36eb6015900e03ec092afc09d48447b3b2e3454b))
* stop the service worker from rendering each page a second time ([#580](https://github.com/smithadifd/hoard/issues/580)) ([e4338f6](https://github.com/smithadifd/hoard/commit/e4338f62f586c4ce8d3963ea419d28dccbaf2514))
* **sync:** keep wishlist games added while a sync waits on Steam ([#601](https://github.com/smithadifd/hoard/issues/601)) ([0f6ce4f](https://github.com/smithadifd/hoard/commit/0f6ce4f26a1bc0f93dcbcbdd8a064fe82dfd7dc1))
* **sync:** keep wishlist games when Steam's answer is short ([#598](https://github.com/smithadifd/hoard/issues/598)) ([fdddfc1](https://github.com/smithadifd/hoard/commit/fdddfc1aa9d3aef9d6936f7361ac617f3f1d6581))
* **sync:** log whether Steam's wishlist count matches the list ([#606](https://github.com/smithadifd/hoard/issues/606)) ([0b07e49](https://github.com/smithadifd/hoard/commit/0b07e498ac7ad2061bb78650244800f7b3c29e69))
* tell an IsThereAnyDeal outage from a game it does not know ([#577](https://github.com/smithadifd/hoard/issues/577)) ([f81ab18](https://github.com/smithadifd/hoard/commit/f81ab18d27d5a832162c60b419f26b46533fdd12))
* **ui:** fix the bell badge, value counts and encoded description text ([#596](https://github.com/smithadifd/hoard/issues/596)) ([47de903](https://github.com/smithadifd/hoard/commit/47de9032da454a75f871bc65fea9cf15ab81bff7))
* **ui:** request the next page before the list end is on screen ([#607](https://github.com/smithadifd/hoard/issues/607)) ([785b521](https://github.com/smithadifd/hoard/commit/785b521d15bf5fd06f6daadd09d81a5f6d697726))

## [1.2.0](https://github.com/smithadifd/hoard/compare/v1.1.0...v1.2.0) (2026-12-22)


### Features

* add the backlog shelf selection rule, query and API ([#523](https://github.com/smithadifd/hoard/issues/523)) ([45b9526](https://github.com/smithadifd/hoard/commit/45b95264c8749544d7132a0217fc99c1eb6ea40d))
* add the purchase outcomes data layer ([#529](https://github.com/smithadifd/hoard/issues/529)) ([59644ec](https://github.com/smithadifd/hoard/commit/59644ec0f6ebfde995231a2a7ec939d0794115d6))
* classify a current price as a new low, a repeat or not judgeable ([#533](https://github.com/smithadifd/hoard/issues/533)) ([6e265bd](https://github.com/smithadifd/hoard/commit/6e265bd86164db3d1ce31d7ba86e4985924c64e3))
* collect Steam reviewer hours during setup and retire scheduled HLTB ([#538](https://github.com/smithadifd/hoard/issues/538)) ([e34ced4](https://github.com/smithadifd/hoard/commit/e34ced4f6a034c027db9b38d3e00bd97e994749e))
* make Done one flag that leaves every play list, and stop predicting finishes ([#527](https://github.com/smithadifd/hoard/issues/527)) ([e6bf3ee](https://github.com/smithadifd/hoard/commit/e6bf3eeb54a3f6d74fdbf794cbb5ebabd9e06253))
* sample Steam reviewer hours during the onboarding drain ([#534](https://github.com/smithadifd/hoard/issues/534)) ([d8cf889](https://github.com/smithadifd/hoard/commit/d8cf88943070b1ee52c3a69761c4310fdf63e731))
* sample Steam reviewer hours for owned games and catch up medians missed in the outage ([#525](https://github.com/smithadifd/hoard/issues/525)) ([6fa872b](https://github.com/smithadifd/hoard/commit/6fa872b0c43e3fb21701666d5b534a1982d329df))
* store the purchase date separately from when a price was typed in ([#520](https://github.com/smithadifd/hoard/issues/520)) ([f7914cb](https://github.com/smithadifd/hoard/commit/f7914cb281586def96ac09aaf8a99fe61140c7b5))


### Bug Fixes

* alert on a same-day new low when price history begins today ([#530](https://github.com/smithadifd/hoard/issues/530)) ([22eb2c5](https://github.com/smithadifd/hoard/commit/22eb2c5978c24706adb248680b53a495c59e311d))
* keep a recorded $0 price when only the purchase date is edited ([#526](https://github.com/smithadifd/hoard/issues/526)) ([6026d14](https://github.com/smithadifd/hoard/commit/6026d14fe95be213109465723acdb26c7e6b120c))
* label stale prices and keep them out of alerts ([#531](https://github.com/smithadifd/hoard/issues/531)) ([130f68a](https://github.com/smithadifd/hoard/commit/130f68a1040e8c4ccc4dba2a32d5b04399f475e1))
* let an opened shelf card rotate the same day ([#528](https://github.com/smithadifd/hoard/issues/528)) ([667a0e1](https://github.com/smithadifd/hoard/commit/667a0e1d7bb0459618769a8e11cd42764a96d983))
* pick one latest price for cards, sorts, filters and alerts ([#521](https://github.com/smithadifd/hoard/issues/521)) ([6cd8cb9](https://github.com/smithadifd/hoard/commit/6cd8cb985f1cbbd87c362ef10c8dc570661b57d9))
* skip a NULL earlier-date low when picking the new-low baseline ([#532](https://github.com/smithadifd/hoard/issues/532)) ([22de5f1](https://github.com/smithadifd/hoard/commit/22de5f10ebe42e34805ca6d2c2079ac7418219d3))

## [1.1.0](https://github.com/smithadifd/hoard/compare/v1.0.0...v1.1.0) (2026-12-21)


### Features

* show Steam playtime coverage and warn when usable samples stop arriving ([#512](https://github.com/smithadifd/hoard/issues/512)) ([56f5266](https://github.com/smithadifd/hoard/commit/56f526650b36a0ce145a33d57acd11264d1f6f0a))


### Bug Fixes

* **demo-export:** scrub every user-linked table and test the export ([#499](https://github.com/smithadifd/hoard/issues/499)) ([13341a6](https://github.com/smithadifd/hoard/commit/13341a6e349aa7212056413b7227aa577f882569))
* **gitignore:** ignore production and demo env files ([#498](https://github.com/smithadifd/hoard/issues/498)) ([aeb8c4e](https://github.com/smithadifd/hoard/commit/aeb8c4e6aaf9845f4d0c132f6f2e4707525b9dde))
* journal nullable game release status repair ([#511](https://github.com/smithadifd/hoard/issues/511)) ([5e2371d](https://github.com/smithadifd/hoard/commit/5e2371df6442a9e6be6efc9320f7cd0910c002a6))
* keep auto alerts after unwatch and name the interest rating ([#516](https://github.com/smithadifd/hoard/issues/516)) ([f674278](https://github.com/smithadifd/hoard/commit/f6742782199ac89c68682ce42db8699caace1a1b))
* **lint:** read the directive prologue the way the compiler does ([#497](https://github.com/smithadifd/hoard/issues/497)) ([89f2f98](https://github.com/smithadifd/hoard/commit/89f2f981df002cf08ae83bcb7a62d69e5f5fe734))
* make sync health alerts fire and stop logging failed syncs as success ([#510](https://github.com/smithadifd/hoard/issues/510)) ([1a44ac4](https://github.com/smithadifd/hoard/commit/1a44ac47b7ba5af389f84759dc6e1126d932b513))
* read Steam reviews from GetAppReviews and alert when review fetches fail ([#509](https://github.com/smithadifd/hoard/issues/509)) ([a93996e](https://github.com/smithadifd/hoard/commit/a93996e772140897d5a8afe75787a6e4a517b2fe))
* split large Discord digests, log rejected sends and catch a missed digest hour ([#517](https://github.com/smithadifd/hoard/issues/517)) ([c74c6b7](https://github.com/smithadifd/hoard/commit/c74c6b78dc75a8883ca7e871fcb945ee4888e8a0))
* upsert the day's live price snapshot instead of dropping the noon check ([#515](https://github.com/smithadifd/hoard/issues/515)) ([fed4122](https://github.com/smithadifd/hoard/commit/fed41228279869e471048d52c8c8b1a77705b71a))

## 1.0.0 (2026-11-18)

This is the baseline version in `package.json` when automated releases were adopted. It was never tagged. The earlier phase-by-phase history is in the [docs site changelog](https://smithadifd.github.io/hoard/changelog/). Newer entries above this one are written by release-please.
