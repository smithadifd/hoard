# Changelog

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
