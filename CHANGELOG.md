# Changelog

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
