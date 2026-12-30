# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.120.6](https://github.com/william0wang/zcode-acp/compare/v0.120.5...v0.120.6) (2026-12-30)


### Bug Fixes

* land a successful app update back at idle instead of a lingering done ([fb16dfb](https://github.com/william0wang/zcode-acp/commit/fb16dfb47f3a57dc2fd42bd2ccb1196226c13541))

## [0.120.5](https://github.com/william0wang/zcode-acp/compare/v0.120.4...v0.120.5) (2026-12-30)


### Bug Fixes

* pin desktop bundle 4.2.4 (bundle audit 2026-12-30, no protocol drift) ([b3ffe8b](https://github.com/william0wang/zcode-acp/commit/b3ffe8b1533c6681815b9385a96eea5752604818))

## [0.120.4](https://github.com/william0wang/zcode-acp/compare/v0.120.3...v0.120.4) (2026-12-30)


### Bug Fixes

* pin desktop bundle 4.2.3 (bundle audit 2026-12-30, no protocol drift) ([9e47227](https://github.com/william0wang/zcode-acp/commit/9e4722787efe4002106b558048e29376dfd03562))

## [0.120.3](https://github.com/william0wang/zcode-acp/compare/v0.120.2...v0.120.3) (2026-12-30)


### Bug Fixes

* **session:** honor cancellation and final close before prompt registration ([#603](https://github.com/william0wang/zcode-acp/issues/603)) ([874100c](https://github.com/william0wang/zcode-acp/commit/874100ce6fc7933715167725e782782bcc4eb445))

## [0.120.2](https://github.com/william0wang/zcode-acp/compare/v0.120.1...v0.120.2) (2026-12-29)


### Bug Fixes

* answer credential cipher at arrival and drain server requests while holding ([#612](https://github.com/william0wang/zcode-acp/issues/612)) ([e648350](https://github.com/william0wang/zcode-acp/commit/e648350ce40c3de54fe8b392691114002a2243a7))

## [0.120.1](https://github.com/william0wang/zcode-acp/compare/v0.120.0...v0.120.1) (2026-12-28)


### Bug Fixes

* isolate the catalog probe from the process-wide v4 tracker ([#602](https://github.com/william0wang/zcode-acp/issues/602)) ([051b6ad](https://github.com/william0wang/zcode-acp/commit/051b6addd98459a735350b2251d9414ed61dd50f))
* keep live turn running when a non-owner session alias closes ([#609](https://github.com/william0wang/zcode-acp/issues/609)) ([211cab8](https://github.com/william0wang/zcode-acp/commit/211cab8e278d7ac7144dcb181d9c955eaa3eddad))
* **pi:** filter sessions by working directory before pagination ([#608](https://github.com/william0wang/zcode-acp/issues/608)) ([78216f1](https://github.com/william0wang/zcode-acp/commit/78216f1b0645382846c1e2a06350a04ebd17223d))
* **pi:** preserve session renames and clears at title window boundaries ([#606](https://github.com/william0wang/zcode-acp/issues/606)) ([bec6c4a](https://github.com/william0wang/zcode-acp/commit/bec6c4ae21a574cf1f24f822704655e37a10e9cc))
* **pi:** resolve a live fork source in its own working directory ([#607](https://github.com/william0wang/zcode-acp/issues/607)) ([49a454f](https://github.com/william0wang/zcode-acp/commit/49a454fc23c059d39ef7563f67f76c48291355fd))
* **quota:** keep the antigravity usage run from opening a browser and stop the read when signed out ([#610](https://github.com/william0wang/zcode-acp/issues/610)) ([af5776a](https://github.com/william0wang/zcode-acp/commit/af5776a690a1addbf303b0065061fcdf9da21b8b))
* **session:** preserve newer alias bindings across overlapping restores ([#605](https://github.com/william0wang/zcode-acp/issues/605)) ([b858235](https://github.com/william0wang/zcode-acp/commit/b8582355811197207646ba723a239ba123133bc3))
* **session:** warm plan verdicts for the cold session/new model menu ([#604](https://github.com/william0wang/zcode-acp/issues/604)) ([0bc3bc2](https://github.com/william0wang/zcode-acp/commit/0bc3bc273b988f7bdff684132f5c89c811ea9f8e))

## [0.120.0](https://github.com/william0wang/zcode-acp/compare/v0.119.0...v0.120.0) (2026-12-25)


### Features

* **v1:** serve the official ACP surface alone and drop the pre-4.0 backend compatibility ([#599](https://github.com/william0wang/zcode-acp/issues/599)) ([b417682](https://github.com/william0wang/zcode-acp/commit/b4176829ffc2990d31d6cb18b1f14e7694fb75ad))

## [0.119.0](https://github.com/william0wang/zcode-acp/compare/v0.118.5...v0.119.0) (2026-12-25)


### Features

* **v2:** move usage, diffs, loading, terminals, rewind, quota and titles onto the ACP standard ([#597](https://github.com/william0wang/zcode-acp/issues/597)) ([fa5c9f6](https://github.com/william0wang/zcode-acp/commit/fa5c9f6059ff0af0bdac8d83815eee9412604c63))


### Bug Fixes

* serialize native lazy session alias updates across bridges ([#595](https://github.com/william0wang/zcode-acp/issues/595)) ([ae1bd07](https://github.com/william0wang/zcode-acp/commit/ae1bd076a8c78ca83b17f07330e4218f0ec2c4c1))
* **v2:** keep a notification turn that starts inside a chain member's completion diff to one loop ([#596](https://github.com/william0wang/zcode-acp/issues/596)) ([c8ba550](https://github.com/william0wang/zcode-acp/commit/c8ba550dad40f341810434bd1fa6a954b977d8de))

## [0.118.5](https://github.com/william0wang/zcode-acp/compare/v0.118.4...v0.118.5) (2026-12-22)


### Bug Fixes

* **backend:** frame backend stdout at LF only so a raw U+2028 no longer splits a reply ([#593](https://github.com/william0wang/zcode-acp/issues/593)) ([983ac6d](https://github.com/william0wang/zcode-acp/commit/983ac6de25ebf5994a579b71569cd90af866c80c))

## [0.118.4](https://github.com/william0wang/zcode-acp/compare/v0.118.3...v0.118.4) (2026-12-21)


### Bug Fixes

* **backend:** refresh provider release selection after rapid rewrites ([#586](https://github.com/william0wang/zcode-acp/issues/586)) ([aa00ed8](https://github.com/william0wang/zcode-acp/commit/aa00ed89016a9794e276ebd94e6d1ace82a3926f))
* **config:** detect rapid provider table rewrites with identical timestamps ([#583](https://github.com/william0wang/zcode-acp/issues/583)) ([70771d0](https://github.com/william0wang/zcode-acp/commit/70771d051e9532eed0d5835796fb5a68c0680ee0))
* **config:** refresh personal provider rules and context windows after rapid rewrites ([#587](https://github.com/william0wang/zcode-acp/issues/587)) ([0a95329](https://github.com/william0wang/zcode-acp/commit/0a9532989d00cab77290f0a8725e7a3dfee0511c))
* preserve lazy session aliases across malformed sibling records ([#588](https://github.com/william0wang/zcode-acp/issues/588)) ([b226558](https://github.com/william0wang/zcode-acp/commit/b226558c013182b94e72d98165131540a9f75163))
* **relay:** serialize engine binding updates across bridge processes ([#590](https://github.com/william0wang/zcode-acp/issues/590)) ([8f32e20](https://github.com/william0wang/zcode-acp/commit/8f32e201f29e070a5dfbc7016b5800e2fbf825a9))
* **remote:** ignore dist mtime when hub fingerprints match ([#585](https://github.com/william0wang/zcode-acp/issues/585)) ([ea164aa](https://github.com/william0wang/zcode-acp/commit/ea164aa70172acd40f7e0c645858b94f521bb42a))
* retain prompt keys in acceptance order across restarts ([#589](https://github.com/william0wang/zcode-acp/issues/589)) ([165cfc6](https://github.com/william0wang/zcode-acp/commit/165cfc644532dca00ab490e8bfe8540ebddf93dd))
* **v2:** correlate prompt turn starts by input ID ([#582](https://github.com/william0wang/zcode-acp/issues/582)) ([51da440](https://github.com/william0wang/zcode-acp/commit/51da44043495bb385c5cfe260b25d34ec35d7d12))
* **v2:** pass inputId through the background listener's turn start ([#592](https://github.com/william0wang/zcode-acp/issues/592)) ([74e8da5](https://github.com/william0wang/zcode-acp/commit/74e8da542fdc4764dd166f6b1370927172ea3500))

## [0.118.3](https://github.com/william0wang/zcode-acp/compare/v0.118.2...v0.118.3) (2026-12-18)


### Bug Fixes

* preserve Bash command exit code and failure status ([#580](https://github.com/william0wang/zcode-acp/issues/580)) ([9a01d49](https://github.com/william0wang/zcode-acp/commit/9a01d49ed12da8a22f7b50b6d39f07dec7a8c56a))
* **relay:** persist prompt idempotency across restarts ([#579](https://github.com/william0wang/zcode-acp/issues/579)) ([ec4a937](https://github.com/william0wang/zcode-acp/commit/ec4a937dafa9fe8fc29361447e4516590fbff90c))

## [0.118.2](https://github.com/william0wang/zcode-acp/compare/v0.118.1...v0.118.2) (2026-12-18)


### Bug Fixes

* **backend:** don't detach the backend on Windows so its children stop opening console windows ([#571](https://github.com/william0wang/zcode-acp/issues/571)) ([b8e7ef4](https://github.com/william0wang/zcode-acp/commit/b8e7ef4a5da207b6bf2094fe01572ef9b54e7752))
* **config:** find the standalone coding plan when the built-in table is absent ([#576](https://github.com/william0wang/zcode-acp/issues/576)) ([75179f1](https://github.com/william0wang/zcode-acp/commit/75179f1d96483a49021d2017ce69185cd6da1d55))
* discover standalone ZCode Coding Plan OAuth ([#572](https://github.com/william0wang/zcode-acp/issues/572)) ([3ed433c](https://github.com/william0wang/zcode-acp/commit/3ed433c45959343faf88f1accf7a73e7066df77f))
* **relay:** align replay metadata and resume snapshots ([#570](https://github.com/william0wang/zcode-acp/issues/570)) ([cee81d4](https://github.com/william0wang/zcode-acp/commit/cee81d46786ae0cef3b5e9dfa6a6f6bab3e36891))
* **relay:** send the failed-resume snapshot before the closed view is restored ([#574](https://github.com/william0wang/zcode-acp/issues/574)) ([86539ea](https://github.com/william0wang/zcode-acp/commit/86539ea8257f26c0fb9cb92d89fa3fc9d0c23371))
* **v2:** recheck close holders under the conversation's live spellings ([#575](https://github.com/william0wang/zcode-acp/issues/575)) ([896d0ee](https://github.com/william0wang/zcode-acp/commit/896d0eed7a355dc6248caa1fbf8e01a4c1ae8cff))
* **v2:** recheck holders after force-settle before retiring session ([#568](https://github.com/william0wang/zcode-acp/issues/568)) ([c29fbba](https://github.com/william0wang/zcode-acp/commit/c29fbbad4b6b3f2ec579c6018d069f73e8851305))


### Performance Improvements

* **history:** consolidate fresh index reads and timestamp parsing ([#569](https://github.com/william0wang/zcode-acp/issues/569)) ([308f3af](https://github.com/william0wang/zcode-acp/commit/308f3afc88ee8af8a9eb1c8db62784420d0e65e8))

## [0.118.1](https://github.com/william0wang/zcode-acp/compare/v0.118.0...v0.118.1) (2026-12-16)


### Bug Fixes

* **config:** pin the 4.2.1 desktop bundle for the catalog probe ([#566](https://github.com/william0wang/zcode-acp/issues/566)) ([071b649](https://github.com/william0wang/zcode-acp/commit/071b64951af245e6e112ad490989094f6bc782cc))

## [0.118.0](https://github.com/william0wang/zcode-acp/compare/v0.117.0...v0.118.0) (2026-12-16)


### Features

* move the Node runtime floor to 24 ([#564](https://github.com/william0wang/zcode-acp/issues/564)) ([b2327c4](https://github.com/william0wang/zcode-acp/commit/b2327c44031e066dc5ccc938977c2b900722bd93))

## [0.117.0](https://github.com/william0wang/zcode-acp/compare/v0.116.6...v0.117.0) (2026-12-16)


### Features

* compile the bridge in place and launch the desktop app ([#562](https://github.com/william0wang/zcode-acp/issues/562)) ([4b0c833](https://github.com/william0wang/zcode-acp/commit/4b0c8336f6a0732328069d65c274be74d0868f0e))

## [0.116.6](https://github.com/william0wang/zcode-acp/compare/v0.116.5...v0.116.6) (2026-12-16)


### Bug Fixes

* **config:** resolve personal provider names for registry-snapshot models ([#557](https://github.com/william0wang/zcode-acp/issues/557)) ([16bb2b2](https://github.com/william0wang/zcode-acp/commit/16bb2b256ff527f2f3d2ec764c9b4b056d5b24eb))
* fall back to the OAuth login JWT when the quota CLI's static plan key is stale ([#554](https://github.com/william0wang/zcode-acp/issues/554)) ([1006c1b](https://github.com/william0wang/zcode-acp/commit/1006c1b3b4a115303f8388dde743240d21de1c2b))
* **relay:** harvest the command menu an open, resume or fork answer carries ([#559](https://github.com/william0wang/zcode-acp/issues/559)) ([05119a3](https://github.com/william0wang/zcode-acp/commit/05119a3597187d44148f565bd6ea3ffc7e1b103d))
* **session:** keep the busy turn-state on subscribe failure; release v4 observation on close ([#560](https://github.com/william0wang/zcode-acp/issues/560)) ([70e82eb](https://github.com/william0wang/zcode-acp/commit/70e82ebf3cc1e0f3a1990e3e61b49e8e00b0b7b8))
* **v2:** merge prompt-key writes under the shared file lock ([#558](https://github.com/william0wang/zcode-acp/issues/558)) ([5653dea](https://github.com/william0wang/zcode-acp/commit/5653dea22e444f0343b8656db5507e0ea789dd93))


### Performance Improvements

* **archive:** read archive flags at most once per native session list ([#555](https://github.com/william0wang/zcode-acp/issues/555)) ([7f5fe9c](https://github.com/william0wang/zcode-acp/commit/7f5fe9c07a0d523e007b317fd8162b099b2b2e67))

## [0.116.5](https://github.com/william0wang/zcode-acp/compare/v0.116.4...v0.116.5) (2026-12-13)


### Bug Fixes

* **backend:** use the selected Windows desktop entry for version checks ([c459916](https://github.com/william0wang/zcode-acp/commit/c459916f306323f1ca8b658e21b680f9648fd462))
* **relay:** follow engine cursors when listing sessions and history ([b002b6a](https://github.com/william0wang/zcode-acp/commit/b002b6ab886ce193184f6175284474c4b37c6155))
* **remote:** include older ZCode sessions in project history ([0322f63](https://github.com/william0wang/zcode-acp/commit/0322f639e00c24ccf36535a5ed5c51ef924c8cb3))
* **v2:** coalesce prompt retries during insertion and lazy creation ([1af0812](https://github.com/william0wang/zcode-acp/commit/1af0812c50b18e64b490f1fa13707013d2635a97))
* **v2:** preserve a queue pause when an automatic drain retries ([c758889](https://github.com/william0wang/zcode-acp/commit/c758889d12641900075f714fda57405fda3675b1))

## [0.116.4](https://github.com/william0wang/zcode-acp/compare/v0.116.3...v0.116.4) (2026-12-13)


### Bug Fixes

* **relay:** answer a mid-turn attach on pi from its own session files ([f6e0457](https://github.com/william0wang/zcode-acp/commit/f6e04577a2a4cfad53cc9bf83f0000bd50f19309))

## [0.116.3](https://github.com/william0wang/zcode-acp/compare/v0.116.2...v0.116.3) (2026-12-11)


### Bug Fixes

* **relay:** slice at whole user messages, keep pages out of the transcript, answer the reconcile attach ([#540](https://github.com/william0wang/zcode-acp/issues/540)) ([be75838](https://github.com/william0wang/zcode-acp/commit/be75838bea690af6185179a79b1aa9e5ad6bae41))

## [0.116.2](https://github.com/william0wang/zcode-acp/compare/v0.116.1...v0.116.2) (2026-12-11)


### Bug Fixes

* **relay:** serve the clients' _zcode_tail replay contract from the engine store ([#538](https://github.com/william0wang/zcode-acp/issues/538)) ([08d7bcb](https://github.com/william0wang/zcode-acp/commit/08d7bcbdf6aa1ecab9df2924b8edd4c029140983))

## [0.116.1](https://github.com/william0wang/zcode-acp/compare/v0.116.0...v0.116.1) (2026-12-11)


### Bug Fixes

* **v2:** drain the queue behind a cancel and stop the interrupted reply from replaying ([#536](https://github.com/william0wang/zcode-acp/issues/536)) ([3c1dc77](https://github.com/william0wang/zcode-acp/commit/3c1dc77ba5ad1a77a4aadc7bd79f8fc9fefbfdda))

## [0.116.0](https://github.com/william0wang/zcode-acp/compare/v0.115.0...v0.116.0) (2026-12-11)


### Features

* publish the turn rate from the bridge, live while a ZCode turn runs ([#533](https://github.com/william0wang/zcode-acp/issues/533)) ([4c04f9d](https://github.com/william0wang/zcode-acp/commit/4c04f9ddb660cf9b7cf3eec69ff9b51a282776d2))


### Bug Fixes

* **v2:** baseline an abandoned turn's messages before a backend-owned turn's completion diff ([#534](https://github.com/william0wang/zcode-acp/issues/534)) ([760b6ee](https://github.com/william0wang/zcode-acp/commit/760b6eef221f629f8daf0b0a4d9e9a9acaae8458))

## [0.115.0](https://github.com/william0wang/zcode-acp/compare/v0.114.3...v0.115.0) (2026-12-11)


### Features

* **hub:** queue durable purge completion for offline workspaces ([#496](https://github.com/william0wang/zcode-acp/issues/496)) ([86f32ec](https://github.com/william0wang/zcode-acp/commit/86f32ec4ca36a5cb92bf89d8bd6a8445a0c2cecb))

## [0.114.3](https://github.com/william0wang/zcode-acp/compare/v0.114.2...v0.114.3) (2026-12-11)


### Bug Fixes

* **sandbox:** keep a declined sandbox ask reading as one turn on the same backend ([e9909f9](https://github.com/william0wang/zcode-acp/commit/e9909f99ab2da1f8f7175ddf5980e82716d4228c))
* **session:** read an absent legacy config.json as empty and report a refused session create ([e43f42a](https://github.com/william0wang/zcode-acp/commit/e43f42ad69f1c9e18562f38bde9c5ab1f19be24b))
* **stats:** drop each model request's wait for its first output from llmMs ([193624d](https://github.com/william0wang/zcode-acp/commit/193624da342ab8ab5fcb5eafeaba0b04795ea920))

## [0.114.2](https://github.com/william0wang/zcode-acp/compare/v0.114.1...v0.114.2) (2026-12-10)


### Bug Fixes

* **v2:** drop duplicated text deltas and settle the items the safety net retires ([#527](https://github.com/william0wang/zcode-acp/issues/527)) ([ca80322](https://github.com/william0wang/zcode-acp/commit/ca803225f1becb1bd29fd8b38444c7c762eaed68))

## [0.114.1](https://github.com/william0wang/zcode-acp/compare/v0.114.0...v0.114.1) (2026-12-10)


### Bug Fixes

* **relay:** align ACP v2 replay, capabilities and session responses ([#523](https://github.com/william0wang/zcode-acp/issues/523)) ([fc20297](https://github.com/william0wang/zcode-acp/commit/fc202973373b4fb20747af4d3ab4b68415a1b3e8))
* **v2:** consume session/list pagination cursor ([#521](https://github.com/william0wang/zcode-acp/issues/521)) ([ad4be25](https://github.com/william0wang/zcode-acp/commit/ad4be25dd99ba1553fd5623c96ddcab5e60868e4))
* **v2:** keep session resume replay scoped to the requesting client ([#522](https://github.com/william0wang/zcode-acp/issues/522)) ([8365f3a](https://github.com/william0wang/zcode-acp/commit/8365f3aa1d84056172d778ba6ccffa6fc5118b55))

## [0.114.0](https://github.com/william0wang/zcode-acp/compare/v0.113.2...v0.114.0) (2026-12-10)


### Features

* **relay:** fork cursors, dialog forms and compaction rows on relay engines ([#524](https://github.com/william0wang/zcode-acp/issues/524)) ([b5b502e](https://github.com/william0wang/zcode-acp/commit/b5b502e5af34397382dd93034bf92329fea47d76))

## [0.113.2](https://github.com/william0wang/zcode-acp/compare/v0.113.1...v0.113.2) (2026-12-10)


### Bug Fixes

* **resolve:** launch a linked CLI entry on a Node the probe accepts ([#519](https://github.com/william0wang/zcode-acp/issues/519)) ([7c243ff](https://github.com/william0wang/zcode-acp/commit/7c243ff93898b3a5fd89b5512d63db665ab98c0e))

## [0.113.1](https://github.com/william0wang/zcode-acp/compare/v0.113.0...v0.113.1) (2026-12-10)


### Bug Fixes

* **resolve:** refuse a Node the ZCode CLI cannot run on and say how to upgrade ([#517](https://github.com/william0wang/zcode-acp/issues/517)) ([74a0403](https://github.com/william0wang/zcode-acp/commit/74a04033de9611a52eec621ca0ef5e6aecbac3aa))

## [0.113.0](https://github.com/william0wang/zcode-acp/compare/v0.112.1...v0.113.0) (2026-12-09)


### Features

* honor ZCODE_BIN as the desktop bundle entry on every platform ([#502](https://github.com/william0wang/zcode-acp/issues/502)) ([3c51623](https://github.com/william0wang/zcode-acp/commit/3c51623713a65d7d120c94a6d7baaf60129d2183))

## [0.112.1](https://github.com/william0wang/zcode-acp/compare/v0.112.0...v0.112.1) (2026-12-09)


### Bug Fixes

* **config:** prefer the runtime provider table on a revision tie so the CLI can lock it ([#513](https://github.com/william0wang/zcode-acp/issues/513)) ([2695deb](https://github.com/william0wang/zcode-acp/commit/2695deb2aa1c117f5dc2d8a8fab53fe560d64efd))

## [0.112.0](https://github.com/william0wang/zcode-acp/compare/v0.111.0...v0.112.0) (2026-12-09)


### Features

* **remote:** add a maintenance sweep for task-index rows whose session data is gone ([#510](https://github.com/william0wang/zcode-acp/issues/510)) ([262e3d7](https://github.com/william0wang/zcode-acp/commit/262e3d7bc909830838d0be2c48118b8316ed4377))

## [0.111.0](https://github.com/william0wang/zcode-acp/compare/v0.110.0...v0.111.0) (2026-12-09)


### Features

* **relay:** publish turn clocks, trigger auto-compaction and declare file access on relay engines ([#508](https://github.com/william0wang/zcode-acp/issues/508)) ([e5a8ca3](https://github.com/william0wang/zcode-acp/commit/e5a8ca382754491b1f9e9cde2e8a7680ce8a0076))


### Bug Fixes

* **config:** pin the 4.2.0 desktop bundle so a Bun host runs the catalog probe ([#506](https://github.com/william0wang/zcode-acp/issues/506)) ([1d3949f](https://github.com/william0wang/zcode-acp/commit/1d3949f03a14cd1183a10a62767e4c947e80dc2d))

## [0.110.0](https://github.com/william0wang/zcode-acp/compare/v0.109.1...v0.110.0) (2026-12-09)


### Features

* **engines:** pi modes, context gauge and generated session titles ([#504](https://github.com/william0wang/zcode-acp/issues/504)) ([33f4e13](https://github.com/william0wang/zcode-acp/commit/33f4e13b28c1cbcb9e8148a7247e337ec6904929))


### Bug Fixes

* **session:** re-seed the Plan record after a resume flight so a Plan session is not shown at its base mode ([#503](https://github.com/william0wang/zcode-acp/issues/503)) ([6b7cd93](https://github.com/william0wang/zcode-acp/commit/6b7cd93fd5af6c9cc0609a9ee69ba4f1469c2615))

## [0.109.1](https://github.com/william0wang/zcode-acp/compare/v0.109.0...v0.109.1) (2026-12-08)


### Bug Fixes

* **session:** stopping a turn no longer arms the auto-compaction that kept the session busy ([#500](https://github.com/william0wang/zcode-acp/issues/500)) ([ae7a007](https://github.com/william0wang/zcode-acp/commit/ae7a0079b39b57457b49bb8a7546e99467150ebd))

## [0.109.0](https://github.com/william0wang/zcode-acp/compare/v0.108.0...v0.109.0) (2026-12-08)


### Features

* align the bridge with ZCode 4.2.0 (subagent resume, parked, PAT scope, data root) ([#498](https://github.com/william0wang/zcode-acp/issues/498)) ([e7c5db7](https://github.com/william0wang/zcode-acp/commit/e7c5db79263b5eade9b294ab217619a0ad3fffb4))


### Bug Fixes

* **settings:** reset cards answer a missing sign-in with an actionable error ([#497](https://github.com/william0wang/zcode-acp/issues/497)) ([40bb51d](https://github.com/william0wang/zcode-acp/commit/40bb51d988028bc11bc70d1bbe970def896e01bb))

## [0.108.0](https://github.com/william0wang/zcode-acp/compare/v0.107.0...v0.108.0) (2026-12-08)


### Features

* **relay:** finish the antigravity engine's history, config options and queue for both faces ([48235b0](https://github.com/william0wang/zcode-acp/commit/48235b0c76595d8aa172a8665b11eb3fd79ec9c1))

## [0.107.0](https://github.com/william0wang/zcode-acp/compare/v0.106.0...v0.107.0) (2026-12-07)


### Features

* **account-provider:** support Team Coding Plan models and team-scoped project tokens ([#490](https://github.com/william0wang/zcode-acp/issues/490)) ([d3c1fac](https://github.com/william0wang/zcode-acp/commit/d3c1facc0db38e150f5f69048b6e39e1acf752d7))
* add an Antigravity segment to the quota dock line and fix the 5h window label ([ba3bd63](https://github.com/william0wang/zcode-acp/commit/ba3bd6385472f367a0c179d9a1635fcabd5e80d6))
* offer every engine the hub catalogs instead of a per-client allowlist ([aba8c44](https://github.com/william0wang/zcode-acp/commit/aba8c4403753e0891e448439fcf3524c03cef429))


### Bug Fixes

* advertise ACP v2 commands to notification-only clients ([#488](https://github.com/william0wang/zcode-acp/issues/488)) ([f2f8a09](https://github.com/william0wang/zcode-acp/commit/f2f8a0946abff184da25e5d194328cd6d0be6c97))
* await the cold catalog probe before answering session/new ([#492](https://github.com/william0wang/zcode-acp/issues/492)) ([c99b2ae](https://github.com/william0wang/zcode-acp/commit/c99b2ae1fca522fa4d3283124ed58b8ff6f739c4)), closes [#491](https://github.com/william0wang/zcode-acp/issues/491)
* support enc:v2:env credential store entries on Linux/headless ([#489](https://github.com/william0wang/zcode-acp/issues/489)) ([b3bc5f2](https://github.com/william0wang/zcode-acp/commit/b3bc5f26ce0b69adbaf62d1cec4b1cd134da0235))

## [0.106.0](https://github.com/william0wang/zcode-acp/compare/v0.105.0...v0.106.0) (2026-12-05)


### Features

* route every engine into ACP v1 editors and add the pi engine through an in-house adapter ([#484](https://github.com/william0wang/zcode-acp/issues/484)) ([2ab6f8d](https://github.com/william0wang/zcode-acp/commit/2ab6f8d3cbd3b12d8e4fb823f557393cf0e281f0))


### Bug Fixes

* bound the notification-turn settle wait so a session stays loadable ([#485](https://github.com/william0wang/zcode-acp/issues/485)) ([eab2374](https://github.com/william0wang/zcode-acp/commit/eab2374c3c71693ea619271664a073de82bf18ce))
* report the install hint when an upstream agent fails to spawn on a Bun host ([#486](https://github.com/william0wang/zcode-acp/issues/486)) ([fb20f3c](https://github.com/william0wang/zcode-acp/commit/fb20f3ceaa90ce0c5dd4713c591bf04ee6760840))

## [0.105.0](https://github.com/william0wang/zcode-acp/compare/v0.104.0...v0.105.0) (2026-12-05)


### Features

* add the Antigravity engine's limits to the combined quota behind their own cache ([#482](https://github.com/william0wang/zcode-acp/issues/482)) ([2dc31a3](https://github.com/william0wang/zcode-acp/commit/2dc31a334e161d195f3d0d2aae75ece841f387a1))

## [0.104.0](https://github.com/william0wang/zcode-acp/compare/v0.103.1...v0.104.0) (2026-12-04)


### Features

* add a generic ACP relay and route the hub by backend kind ([#480](https://github.com/william0wang/zcode-acp/issues/480)) ([0924fb1](https://github.com/william0wang/zcode-acp/commit/0924fb15ae058b85a3e4d5e4b6337d96772074f8))

## [0.103.1](https://github.com/william0wang/zcode-acp/compare/v0.103.0...v0.103.1) (2026-12-03)


### Bug Fixes

* defer v4 queue drain until compaction settles and never drop queued turns ([#476](https://github.com/william0wang/zcode-acp/issues/476)) ([84c6bf0](https://github.com/william0wang/zcode-acp/commit/84c6bf0219c0fac4104eb456c6339e3ff6fe0a81))

## [0.103.0](https://github.com/william0wang/zcode-acp/compare/v0.102.0...v0.103.0) (2026-12-03)


### Features

* fix V2 terminal subagent capabilities and wire V1 subagents and plan updates ([#474](https://github.com/william0wang/zcode-acp/issues/474)) ([0595c7e](https://github.com/william0wang/zcode-acp/commit/0595c7ea97b2911b349e6f8850967648e717a055))

## [0.102.0](https://github.com/william0wang/zcode-acp/compare/v0.101.0...v0.102.0) (2026-12-03)


### Features

* send standard tool call names in ACP V1 and V2 ([#471](https://github.com/william0wang/zcode-acp/issues/471)) ([fc28078](https://github.com/william0wang/zcode-acp/commit/fc280787eab7e0dddb5ac4214b4f65b26534b3b3))


### Bug Fixes

* add ZCode 4.1.2 desktop bundle digest to deferred catalog probe pin ([#472](https://github.com/william0wang/zcode-acp/issues/472)) ([3fd51be](https://github.com/william0wang/zcode-acp/commit/3fd51bed2e607bf5c2877c7f948bacfee2a20381))

## [0.101.0](https://github.com/william0wang/zcode-acp/compare/v0.100.3...v0.101.0) (2026-12-02)


### Features

* add ACP session notices and fix compaction updates ([#469](https://github.com/william0wang/zcode-acp/issues/469)) ([30fe072](https://github.com/william0wang/zcode-acp/commit/30fe07260d37cdc2a4b9aa75281070d6dcd25035))

## [0.100.3](https://github.com/william0wang/zcode-acp/compare/v0.100.2...v0.100.3) (2026-12-02)


### Bug Fixes

* stabilize V2 turn sync, compaction visibility, and manual /compact feedback ([#467](https://github.com/william0wang/zcode-acp/issues/467)) ([69154b4](https://github.com/william0wang/zcode-acp/commit/69154b4e0824f67b1ba45f9c1d9218fc315dd485))

## [0.100.2](https://github.com/william0wang/zcode-acp/compare/v0.100.1...v0.100.2) (2026-12-02)


### Bug Fixes

* arm auto-compact on backend-owned turns, restore V2 suggestions, harden stderr and goal-loop loading ([2325ff7](https://github.com/william0wang/zcode-acp/commit/2325ff79cc3804371a74f811dd68fee902b45338))

## [0.100.1](https://github.com/william0wang/zcode-acp/compare/v0.100.0...v0.100.1) (2026-12-01)


### Bug Fixes

* stabilize V2 turn lifecycle, event subscription, and WeCom notifications ([5770e27](https://github.com/william0wang/zcode-acp/commit/5770e27759ac7dbf9cd6bc7b3fb8ebb998c0a6d1))

## [0.100.0](https://github.com/william0wang/zcode-acp/compare/v0.99.0...v0.100.0) (2026-12-01)


### Features

* backend exit observability + explicit pending-background-work signal ([#453](https://github.com/william0wang/zcode-acp/issues/453)) ([026ab25](https://github.com/william0wang/zcode-acp/commit/026ab25852e069e0c254b6c38de546f5ba7711b6))


### Bug Fixes

* classify a subagent from its spawn event so the held prompt waits for it ([#461](https://github.com/william0wang/zcode-acp/issues/461)) ([715a309](https://github.com/william0wang/zcode-acp/commit/715a30904a6f25057126455aa188da3466751270))

## [0.99.0](https://github.com/william0wang/zcode-acp/compare/v0.98.0...v0.99.0) (2026-12-01)


### Features

* stream background shell output live and convert client MCP servers to the backend's wire shape ([#459](https://github.com/william0wang/zcode-acp/issues/459)) ([9658d52](https://github.com/william0wang/zcode-acp/commit/9658d522b32117489f798ab236887166e6acc249))


### Bug Fixes

* answer V1 session/fork in the ACP draft's shape and populate fork scope ([#455](https://github.com/william0wang/zcode-acp/issues/455)) ([d841252](https://github.com/william0wang/zcode-acp/commit/d841252862162af729f6e4940d68e0bf13e5cf25))
* take zcode-acp-martty 0.3.1-zcode.2 so the TUI routes a fork's first prompt ([#460](https://github.com/william0wang/zcode-acp/issues/460)) ([5b5e84f](https://github.com/william0wang/zcode-acp/commit/5b5e84ffea5d33901bfba80d7f37c4acb32e610c))

## [0.98.0](https://github.com/william0wang/zcode-acp/compare/v0.97.0...v0.98.0) (2026-11-30)


### Features

* serve the ACP V2 protocol surface alongside V1 and gate coding-plan keys for client request signing ([#451](https://github.com/william0wang/zcode-acp/issues/451)) ([da9e6e0](https://github.com/william0wang/zcode-acp/commit/da9e6e050cebe35e44f92012508d94ca403a1e9f))

## [0.97.0](https://github.com/william0wang/zcode-acp/compare/v0.96.4...v0.97.0) (2026-11-28)


### Features

* judge bridge-initiated compaction by occupancy and send a must-keep list ([#448](https://github.com/william0wang/zcode-acp/issues/448)) ([19d8735](https://github.com/william0wang/zcode-acp/commit/19d8735f3c3e9d2f3be30519349807473a85a475))


### Performance Improvements

* memoize the app.asar version read and zcode CLI discovery ([#447](https://github.com/william0wang/zcode-acp/issues/447)) ([984bef5](https://github.com/william0wang/zcode-acp/commit/984bef5b6b57e8498221de579c1db2bf8640a689))

## [0.96.4](https://github.com/william0wang/zcode-acp/compare/v0.96.3...v0.96.4) (2026-11-28)


### Bug Fixes

* document the opt-in Project Memory switch ([#444](https://github.com/william0wang/zcode-acp/issues/444)) ([6cd8dc8](https://github.com/william0wang/zcode-acp/commit/6cd8dc803cfd4fd6c3d1238f733a1710217b4276))

## [0.96.3](https://github.com/william0wang/zcode-acp/compare/v0.96.2...v0.96.3) (2026-11-27)


### Bug Fixes

* surface terminal turn failures and never resend a content-safety refusal ([#442](https://github.com/william0wang/zcode-acp/issues/442)) ([6fa8c5d](https://github.com/william0wang/zcode-acp/commit/6fa8c5d2b4ea8c4416ea51d60689c8fd5c59ce51))

## [0.96.2](https://github.com/william0wang/zcode-acp/compare/v0.96.1...v0.96.2) (2026-11-27)


### Bug Fixes

* yield to the bundled zcode.cjs over the Linux desktop launcher ([#440](https://github.com/william0wang/zcode-acp/issues/440)) ([a8e1045](https://github.com/william0wang/zcode-acp/commit/a8e10457f5c639b0f661dccff1f6834c727f270d))

## [0.96.1](https://github.com/william0wang/zcode-acp/compare/v0.96.0...v0.96.1) (2026-11-27)


### Bug Fixes

* read the desktop bundle on Linux ([#435](https://github.com/william0wang/zcode-acp/issues/435)) ([0a2282d](https://github.com/william0wang/zcode-acp/commit/0a2282deba48593216d518417c154506144074c5))

## [0.96.0](https://github.com/william0wang/zcode-acp/compare/v0.95.1...v0.96.0) (2026-11-27)


### Features

* bridge-measured llm-only turn clock and restored per-project sandbox grants ([#437](https://github.com/william0wang/zcode-acp/issues/437)) ([106317a](https://github.com/william0wang/zcode-acp/commit/106317a9027d372bf4f48ebc95d4ffe1f8cd08f7))

## [0.95.1](https://github.com/william0wang/zcode-acp/compare/v0.95.0...v0.95.1) (2026-11-27)


### Bug Fixes

* advertise the base mode when the Plan switch is unknown after a cold recovery ([#432](https://github.com/william0wang/zcode-acp/issues/432)) ([c0ec8a1](https://github.com/william0wang/zcode-acp/commit/c0ec8a127a480bcd6728be33d7ac8197fef51c45))

## [0.95.0](https://github.com/william0wang/zcode-acp/compare/v0.94.1...v0.95.0) (2026-11-27)


### Features

* opt-in switch for ZCode Project Memory ([#431](https://github.com/william0wang/zcode-acp/issues/431)) ([84e0f80](https://github.com/william0wang/zcode-acp/commit/84e0f80e64ed28a3b03c7c48badeaac4cb1f4679))


### Bug Fixes

* merge user MCP servers into client-declared lists ([#428](https://github.com/william0wang/zcode-acp/issues/428)) ([59a36bb](https://github.com/william0wang/zcode-acp/commit/59a36bbd968bf11f7e9da8296f1bdc91f6cce171)), closes [#427](https://github.com/william0wang/zcode-acp/issues/427)
* omit the resume workspace outside serve mode ([#430](https://github.com/william0wang/zcode-acp/issues/430)) ([9f988f7](https://github.com/william0wang/zcode-acp/commit/9f988f7b3363a1737934045afc386ea21174db64))
* report confirmed session modes consistently to ACP clients ([#425](https://github.com/william0wang/zcode-acp/issues/425)) ([0f1f619](https://github.com/william0wang/zcode-acp/commit/0f1f619001765e4999b8a5bdc01288ada3787bd0))

## [0.94.1](https://github.com/william0wang/zcode-acp/compare/v0.94.0...v0.94.1) (2026-11-26)


### Performance Improvements

* drop per-tool-result whole-store reads in the turn loop (ADR-0035) ([668ef24](https://github.com/william0wang/zcode-acp/commit/668ef24f7bd8b5438ec8153d9ae6d104a241baaf))

## [0.94.0](https://github.com/william0wang/zcode-acp/compare/v0.93.1...v0.94.0) (2026-11-25)


### Features

* add a configurable default thought level for new sessions ([#421](https://github.com/william0wang/zcode-acp/issues/421)) ([219474d](https://github.com/william0wang/zcode-acp/commit/219474d068424250a7bef8ca5f87e81c60cb71f0))

## [0.93.1](https://github.com/william0wang/zcode-acp/compare/v0.93.0...v0.93.1) (2026-11-24)


### Bug Fixes

* require node:sea in the interpreter probe so bun is skipped for the 4.0 CLI ([ada339f](https://github.com/william0wang/zcode-acp/commit/ada339fd5392e3933fb11a650ddc605fa706ffb1))

## [0.93.0](https://github.com/william0wang/zcode-acp/compare/v0.92.0...v0.93.0) (2026-11-24)


### Features

* cut finished follow-up turn backlog at send-accept so a new prompt never replays it as its own output ([26a8299](https://github.com/william0wang/zcode-acp/commit/26a8299476a7c1f7baf72835f7eb4b8b9ec81c6d))
* follow the upstream 4.0 subagent background default with a subagents.alwaysBackground config opt-out ([abe8061](https://github.com/william0wang/zcode-acp/commit/abe8061eaa2e3c68986f1c6adbf3b08bbdd8c1e7))
* hold session/prompt open for background subagent work and adopt follow-up turns into it ([b943f57](https://github.com/william0wang/zcode-acp/commit/b943f57ac38aca709d58b710805cc4fbca7e3154))
* sync with upstream ZCode 4.0.0 - reply-language arrival reply, subagent posture pin, onDemand gate fallback ([43db2a2](https://github.com/william0wang/zcode-acp/commit/43db2a23f7becdb1aa8010916d343faa6734118c))

## [0.92.0](https://github.com/william0wang/zcode-acp/compare/v0.91.0...v0.92.0) (2026-11-23)


### Features

* resolve model context windows through the provider table's rule walk ([#416](https://github.com/william0wang/zcode-acp/issues/416)) ([ce6aef9](https://github.com/william0wang/zcode-acp/commit/ce6aef9caa945391d918470a37930e6e888f256a))

## [0.91.0](https://github.com/william0wang/zcode-acp/compare/v0.90.1...v0.91.0) (2026-11-23)


### Features

* follow the upstream model catalog and default to the newest usable model ([#414](https://github.com/william0wang/zcode-acp/issues/414)) ([fbb8d2e](https://github.com/william0wang/zcode-acp/commit/fbb8d2ebc7125de3b076607c3937791e17b63001))

## [0.90.1](https://github.com/william0wang/zcode-acp/compare/v0.90.0...v0.90.1) (2026-11-23)


### Bug Fixes

* read coding-plan credentials through the shared v2-aware store reader ([c2db592](https://github.com/william0wang/zcode-acp/commit/c2db592c5b0a4a9a6ca96523973077e6652d56bf))

## [0.90.0](https://github.com/william0wang/zcode-acp/compare/v0.89.0...v0.90.0) (2026-11-23)


### Features

* add provider create, delete, and reorder settings routes ([6ca300f](https://github.com/william0wang/zcode-acp/commit/6ca300f613ab901a213afabcde1694c6e8320d4e))
* add skill detail, hooks add/remove, and mcp-status settings routes ([61b2281](https://github.com/william0wang/zcode-acp/commit/61b228142d5b126d6af6bee32f20780e7152cc66))
* support ZCode official MCP auth headers and ZCODE_BASE_URL injection ([#411](https://github.com/william0wang/zcode-acp/issues/411)) ([af6cda8](https://github.com/william0wang/zcode-acp/commit/af6cda883ba9637c47ff377d6062842156ad8ec2))

## [0.89.0](https://github.com/william0wang/zcode-acp/compare/v0.88.2...v0.89.0) (2026-11-19)


### Features

* expose edit-and-resend and regenerate over v4 rewind commands ([#409](https://github.com/william0wang/zcode-acp/issues/409)) ([7b3ea56](https://github.com/william0wang/zcode-acp/commit/7b3ea567c731a2379749d00c66c2a9310e4a1f95))

## [0.88.2](https://github.com/william0wang/zcode-acp/compare/v0.88.1...v0.88.2) (2026-11-19)


### Bug Fixes

* make Start Plan entitlement billing-authoritative ([#406](https://github.com/william0wang/zcode-acp/issues/406)) ([#407](https://github.com/william0wang/zcode-acp/issues/407)) ([7ab2d6e](https://github.com/william0wang/zcode-acp/commit/7ab2d6efcab3be12d0b80fea11e87e5eea679785))

## [0.88.1](https://github.com/william0wang/zcode-acp/compare/v0.88.0...v0.88.1) (2026-11-18)


### Bug Fixes

* resolve model refs against the registry snapshot before switching ([#404](https://github.com/william0wang/zcode-acp/issues/404)) ([ae758d7](https://github.com/william0wang/zcode-acp/commit/ae758d7f52945556b698487ab03ae7b2cc87766d))

## [0.88.0](https://github.com/william0wang/zcode-acp/compare/v0.87.0...v0.88.0) (2026-11-17)


### Features

* expose provider metadata to ACP clients via _meta.zcode ([244b4e1](https://github.com/william0wang/zcode-acp/commit/244b4e110247b05a72d95ea192909fcabb57f9db))

## [0.87.0](https://github.com/william0wang/zcode-acp/compare/v0.86.1...v0.87.0) (2026-11-17)


### Features

* **quota:** expose ZCode Start Plan usage via account/usage_stats ([#391](https://github.com/william0wang/zcode-acp/issues/391)) ([8a993e3](https://github.com/william0wang/zcode-acp/commit/8a993e388a67cb8eeb9c1e6d24708316110d6615)), closes [#390](https://github.com/william0wang/zcode-acp/issues/390)
* replace per-project sandbox config with a machine-global allowlist file ([a58706e](https://github.com/william0wang/zcode-acp/commit/a58706eb582c47cf3c9bd8468459eda11e22b8a1))


### Bug Fixes

* **config:** support Windows catalog probe and canonicalize pending account model ids ([#395](https://github.com/william0wang/zcode-acp/issues/395)) ([7fb250e](https://github.com/william0wang/zcode-acp/commit/7fb250ebcdc7b0eea30a2050eaa0aa208a231b3d))
* drop model.streaming events naming a foreign turn in the translator ([c08427f](https://github.com/william0wang/zcode-acp/commit/c08427f51a9567a2b685c8738e36dc7733fc2900))
* ship scripts/postinstall.mjs in the npm package ([eb466b8](https://github.com/william0wang/zcode-acp/commit/eb466b85780294bbd74afc1b396f265d55b4fc0a))
* **win:** cross-platform postinstall and registry discovery for zcode candidates ([#398](https://github.com/william0wang/zcode-acp/issues/398)) ([fb1fe1e](https://github.com/william0wang/zcode-acp/commit/fb1fe1e8fbc72b04cbf33839d4b2f214e2fcc815))

## [0.86.1](https://github.com/william0wang/zcode-acp/compare/v0.86.0...v0.86.1) (2026-11-16)


### Bug Fixes

* wait out an active background notification turn before history reads ([#396](https://github.com/william0wang/zcode-acp/issues/396)) ([6e5f2f4](https://github.com/william0wang/zcode-acp/commit/6e5f2f4f9820cd4f80e4368ae775ca777608ded1))

## [0.86.0](https://github.com/william0wang/zcode-acp/compare/v0.85.3...v0.86.0) (2026-11-16)


### Features

* remove the CLIProxyAPI Gemini quota card ([d7d17f9](https://github.com/william0wang/zcode-acp/commit/d7d17f935cfd588f7c2563405eea02f3a951aaa8))

## [0.85.3](https://github.com/william0wang/zcode-acp/compare/v0.85.2...v0.85.3) (2026-11-15)


### Bug Fixes

* **config:** resolve registry-dialect model refs to display names ([c257591](https://github.com/william0wang/zcode-acp/commit/c25759157cd9fc7992775c17183dd3d21127b891))
* persist advertised model across restarts and pin personal-only providers ([dc9372b](https://github.com/william0wang/zcode-acp/commit/dc9372b7a49dedc63f1d08466073f8abba9bed22))
* pin the advertised model when a lazy session materializes ([#388](https://github.com/william0wang/zcode-acp/issues/388)) ([2facf3f](https://github.com/william0wang/zcode-acp/commit/2facf3ff9ce3fd1b7ed34c095bc9104d196062e2))

## [0.85.2](https://github.com/william0wang/zcode-acp/compare/v0.85.1...v0.85.2) (2026-11-15)


### Bug Fixes

* **remote:** signal retryable hub_going_away on hub shutdown ([008729a](https://github.com/william0wang/zcode-acp/commit/008729afb1c663f19aa2ab969e71667f64a0680c))

## [0.85.1](https://github.com/william0wang/zcode-acp/compare/v0.85.0...v0.85.1) (2026-11-14)


### Bug Fixes

* initialize model catalog from verified backend ([#382](https://github.com/william0wang/zcode-acp/issues/382)) ([2aa6cd6](https://github.com/william0wang/zcode-acp/commit/2aa6cd6076a69780d333d82f453ad0647d5e72d5))
* memoize catalog probe capability and sync model identity invalidation ([4cfc5fd](https://github.com/william0wang/zcode-acp/commit/4cfc5fd30f7c94bd21283af28995138de3067f87))
* **remote:** preserve terminal relay frame opcode when forwarding ([87ffa2e](https://github.com/william0wang/zcode-acp/commit/87ffa2e8ef2d2c68205c01a2aa42827ce8bf5d01))

## [0.85.0](https://github.com/william0wang/zcode-acp/compare/v0.84.3...v0.85.0) (2026-11-14)


### Features

* **remote:** terminal relay for remote terminal execution over the hub (app ADR-0011) ([#383](https://github.com/william0wang/zcode-acp/issues/383)) ([1481bd1](https://github.com/william0wang/zcode-acp/commit/1481bd1ea9cd20c7226d6176b9ca48ad8c779f93))


### Bug Fixes

* preserve workspace when recovering cold sessions ([#381](https://github.com/william0wang/zcode-acp/issues/381)) ([32e9921](https://github.com/william0wang/zcode-acp/commit/32e9921634bb7dd6938a14a471df143b0a07020f))
* **remote:** skip serve workspace pre-check on backends without sessionIds support ([#385](https://github.com/william0wang/zcode-acp/issues/385)) ([6a98771](https://github.com/william0wang/zcode-acp/commit/6a9877147ff58b057f16c3476bfd82783789fda0))

## [0.84.3](https://github.com/william0wang/zcode-acp/compare/v0.84.2...v0.84.3) (2026-11-13)


### Bug Fixes

* **delete:** retire tombstones for backend-unusable sessions; opt-in physical purge via upstream v4 face ([#376](https://github.com/william0wang/zcode-acp/issues/376)) ([ccc2eaa](https://github.com/william0wang/zcode-acp/commit/ccc2eaad004715ad0c9329478eb87fc50c5e32d5))

## [0.84.2](https://github.com/william0wang/zcode-acp/compare/v0.84.1...v0.84.2) (2026-11-12)


### Bug Fixes

* **turn-state:** track backend-initiated foreign turns so wake/subagent turns report running ([c4e8251](https://github.com/william0wang/zcode-acp/commit/c4e825173d1982931befa33850e465fec0ca6c57))

## [0.84.1](https://github.com/william0wang/zcode-acp/compare/v0.84.0...v0.84.1) (2026-11-12)


### Bug Fixes

* **replay:** normalize 3.18+ info.messageId wire shape; content-suppress duplicate turn-end replays ([d2fbb7a](https://github.com/william0wang/zcode-acp/commit/d2fbb7a77dcebc057850ed2bc391aadc58ed6ccd))

## [0.84.0](https://github.com/william0wang/zcode-acp/compare/v0.83.3...v0.84.0) (2026-11-12)


### Features

* **creds:** support the enc:v2:os OS-keyring credential store (desktop 3.18+ migration) ([#374](https://github.com/william0wang/zcode-acp/issues/374)) ([a9f29ac](https://github.com/william0wang/zcode-acp/commit/a9f29ac144b3144d25f2a87eb36793c395abfdf3))
* **win:** resolve the zcode cli and a sqlite-capable node on Windows ([#373](https://github.com/william0wang/zcode-acp/issues/373)) ([1fa57f7](https://github.com/william0wang/zcode-acp/commit/1fa57f7a3e2287e43ec25bc2f6f424ace7a5a194))


### Bug Fixes

* **prompt-content:** keep unaddressable file URIs as references ([#372](https://github.com/william0wang/zcode-acp/issues/372)) ([9b407bb](https://github.com/william0wang/zcode-acp/commit/9b407bbf77dbd7beb60ed95379f20a6fd979ca84))

## [0.83.3](https://github.com/william0wang/zcode-acp/compare/v0.83.2...v0.83.3) (2026-11-10)


### Bug Fixes

* never reuse a serve bridge that runs code older than the on-disk dist ([#369](https://github.com/william0wang/zcode-acp/issues/369)) ([e8396e6](https://github.com/william0wang/zcode-acp/commit/e8396e6b537a13a2b6348b5c92d31f264f02e3e8))

## [0.83.2](https://github.com/william0wang/zcode-acp/compare/v0.83.1...v0.83.2) (2026-11-10)


### Bug Fixes

* entitle Start Plan only when the desktop connection selection is start-plan ([d8ceee1](https://github.com/william0wang/zcode-acp/commit/d8ceee1e868edca096abc3c2bc12677e1d27d4c0))

## [0.83.1](https://github.com/william0wang/zcode-acp/compare/v0.83.0...v0.83.1) (2026-11-10)


### Bug Fixes

* name the editor thread after the conversation adopted by /resume ([e7acb87](https://github.com/william0wang/zcode-acp/commit/e7acb872dd9b22a3381197955f947729b24a555c))

## [0.83.0](https://github.com/william0wang/zcode-acp/compare/v0.82.3...v0.83.0) (2026-11-10)


### Features

* **account-provider:** support official 3.15+ Start Plan runtime auth and models ([#365](https://github.com/william0wang/zcode-acp/issues/365)) ([7316e9a](https://github.com/william0wang/zcode-acp/commit/7316e9ab32cde98690e704886d4a5395591fd124)), closes [#364](https://github.com/william0wang/zcode-acp/issues/364) [#363](https://github.com/william0wang/zcode-acp/issues/363)


### Bug Fixes

* keep serving the last successful CLIProxy quota when a refresh fails ([5fe36e2](https://github.com/william0wang/zcode-acp/commit/5fe36e25b727e80e1f2065369eaf7c7568f36287))

## [0.82.3](https://github.com/william0wang/zcode-acp/compare/v0.82.2...v0.82.3) (2026-11-07)


### Bug Fixes

* stop reading the 3.12-3.14 coding-plan-cache.json entitlement verdict ([#361](https://github.com/william0wang/zcode-acp/issues/361)) ([e8e314b](https://github.com/william0wang/zcode-acp/commit/e8e314b238ddf54524b1d5a245b5ccbc3cc5d5e7)), closes [#359](https://github.com/william0wang/zcode-acp/issues/359)

## [0.82.2](https://github.com/william0wang/zcode-acp/compare/v0.82.1...v0.82.2) (2026-11-07)


### Bug Fixes

* prevent leftover config.json from shadowing 3.15+ OAuth and personal provider state ([#358](https://github.com/william0wang/zcode-acp/issues/358)) ([2532433](https://github.com/william0wang/zcode-acp/commit/2532433bcfa734d4fbdac77e778585e7236baf7a))

## [0.82.1](https://github.com/william0wang/zcode-acp/compare/v0.82.0...v0.82.1) (2026-11-05)


### Bug Fixes

* never arm boot handshake env on Desktop Presence headless spawns ([1775328](https://github.com/william0wang/zcode-acp/commit/177532830a60ca6e327296976c6c0182fbb959ed))
* serve OAuth-derived project tokens on 3.15+ desktop layouts ([#355](https://github.com/william0wang/zcode-acp/issues/355)) ([2a87dad](https://github.com/william0wang/zcode-acp/commit/2a87dad003bec92a789bbf8b15748918167fdf2b))

## [0.82.0](https://github.com/william0wang/zcode-acp/compare/v0.81.0...v0.82.0) (2026-11-02)


### Features

* align eviction recovery with the 0.17.1 session/lifecycle family ([aa9a74f](https://github.com/william0wang/zcode-acp/commit/aa9a74fc1748091bd25ec7245288d0c5f9078096))
* mirror drained steer inputs as user_message_chunk updates ([751c589](https://github.com/william0wang/zcode-acp/commit/751c5897827fcd2f55fcb879fefa4b585df270fe))

## [0.81.0](https://github.com/william0wang/zcode-acp/compare/v0.80.1...v0.81.0) (2026-11-02)


### Features

* restore mid-turn steering via the cross-adapter _session/steering extension over v4/command sendText ([#352](https://github.com/william0wang/zcode-acp/issues/352)) ([279c83b](https://github.com/william0wang/zcode-acp/commit/279c83b2911e9e31807c908d696d0a9fd5687b9a))


### Bug Fixes

* attribute background notification events by turnId so foreground replies are not duplicated ([#351](https://github.com/william0wang/zcode-acp/issues/351)) ([292c196](https://github.com/william0wang/zcode-acp/commit/292c196b5f7957e86f473316d682526ee8bbc8b5))
* denylist the 0.17.1 CronPauseSelf automation tool and record the 3.17.1 source audit ([52aa7e1](https://github.com/william0wang/zcode-acp/commit/52aa7e16546434afb73ce8a0aa355b49cb435e04))
* send the desktop deviceMid on the manifest request so gray-released builds are visible ([4c9a0a9](https://github.com/william0wang/zcode-acp/commit/4c9a0a91860e7de7dfe6a8a9d8e7c9733969e1ea))

## [0.80.1](https://github.com/william0wang/zcode-acp/compare/v0.80.0...v0.80.1) (2026-10-30)


### Bug Fixes

* auto-name sessions exactly once and fan manual renames to every surface via v4 renameSession ([6d9beb5](https://github.com/william0wang/zcode-acp/commit/6d9beb57f03790e06a5e8fd9a992c2ea37d8552d))

## [0.80.0](https://github.com/william0wang/zcode-acp/compare/v0.79.2...v0.80.0) (2026-10-29)


### Features

* **acp:** forward per-turn token usage on the session/prompt result ([#165](https://github.com/william0wang/zcode-acp/issues/165)) ([cc8124a](https://github.com/william0wang/zcode-acp/commit/cc8124a3e1e8abb386d138a185a2767b39feb9ca))
* adapt to ZCode 3.15.1 (guarded mode, dynamicWorkflowMode pass-through) ([364bfb4](https://github.com/william0wang/zcode-acp/commit/364bfb436a357fcc011096e3012073ac9955e139))
* add /quota slash command for GLM Coding Plan usage display ([#10](https://github.com/william0wang/zcode-acp/issues/10)) ([afd8f80](https://github.com/william0wang/zcode-acp/commit/afd8f80283d2728e1cc48930e55d28d2b23ea671))
* add 60%, 95% and 98% quota push tiers ([967d8b7](https://github.com/william0wang/zcode-acp/commit/967d8b73dd1eaffdee9694defbeacd2ed673f68c))
* add API-key fallback source for Opencode Go usage (cookie stays preferred) ([5f57c34](https://github.com/william0wang/zcode-acp/commit/5f57c343b4fc072df09ad38e9aa25686d6a3f6d3))
* add auto-compact push and a 30s user-presence quiet window ([#275](https://github.com/william0wang/zcode-acp/issues/275)) ([5a9c457](https://github.com/william0wang/zcode-acp/commit/5a9c45769b3273ec43abe245c9164e28cbd0536c))
* add configOptions, runtimeModel overlay, model cache, and set_config_option ([b17f898](https://github.com/william0wang/zcode-acp/commit/b17f8980dfb94b10502e4a3d9f2c97cacb2ea841))
* add elicitation form path, deferred available-commands, and English docs ([542d585](https://github.com/william0wang/zcode-acp/commit/542d5853e6156addfb468a24c0125c84da5b8daf))
* add event translators and dispatch with full turn loop ([831a25c](https://github.com/william0wang/zcode-acp/commit/831a25cd587d7bf6a4cfb9b657b87075b9b73ec8))
* add heat-colored progress bars with in-bar overlay to zcode-quota  ([#40](https://github.com/william0wang/zcode-acp/issues/40)) ([a5cb8a1](https://github.com/william0wang/zcode-acp/commit/a5cb8a1ae8201fd2c9fcc51ebffebf4e343e8391))
* add input hint to skills with argument-hint frontmatter ([#19](https://github.com/william0wang/zcode-acp/issues/19)) ([3b15e2f](https://github.com/william0wang/zcode-acp/commit/3b15e2fc4fc429616a5a8ab0df4f794461d5b278))
* add interaction channel with requestPermission, ExitPlanMode, and AskUserQuestion multi-select ([2652e42](https://github.com/william0wang/zcode-acp/commit/2652e42847afb331b49f0d1f086d5973bf9723e5))
* add lastMessageId to replayMeta for client-side reconciliation ([#303](https://github.com/william0wang/zcode-acp/issues/303)) ([3e7a576](https://github.com/william0wang/zcode-acp/commit/3e7a5761d5163339df8c18d963c7e5d50886b74a))
* add Ollama Cloud quota card with dual-plan support and unified quota credentials in user config ([2c9a076](https://github.com/william0wang/zcode-acp/commit/2c9a076e490fab97902f977f9a7a6428ad6e7f67))
* add platform usage stats endpoint for the mobile app usage page ([#288](https://github.com/william0wang/zcode-acp/issues/288)) ([75d5208](https://github.com/william0wang/zcode-acp/commit/75d5208262b7e152e7516c68c144eb8db2d6be14))
* add private terminal coding plan account setup ([#316](https://github.com/william0wang/zcode-acp/issues/316)) ([166b9ac](https://github.com/william0wang/zcode-acp/commit/166b9ac62712411b07c06e0277ef0786cc92b858))
* add remote.projectRoots widening and GET /api/fs/list for browse-and-create ([#307](https://github.com/william0wang/zcode-acp/issues/307)) ([066bb36](https://github.com/william0wang/zcode-acp/commit/066bb36954296df976531e5ce051e909a6f86cba))
* add session lifecycle handlers and wire backend into ACP server ([9074f88](https://github.com/william0wang/zcode-acp/commit/9074f88cf45336f2edc82cf71213952098bc274b))
* add standalone zcode-quota CLI with watch mode ([#13](https://github.com/william0wang/zcode-acp/issues/13)) ([a371f51](https://github.com/william0wang/zcode-acp/commit/a371f51a6041c7567afba53f35c9edbd324dfaa4))
* add tasks-index sync, session title dedup, and graceful shutdown ([e0bd2c1](https://github.com/william0wang/zcode-acp/commit/e0bd2c184b5ae1aa0e8f33e7cfd4ba6fa18437c1))
* add the CLIProxyAPI quota card and converge quota reads on the hub cache ([8f232e3](https://github.com/william0wang/zcode-acp/commit/8f232e30279d1a16f8a25dcf299221ee4222f4fd))
* add workflow run settings amendment route for app parity ([#265](https://github.com/william0wang/zcode-acp/issues/265)) ([627c76c](https://github.com/william0wang/zcode-acp/commit/627c76c17dda0df671d0e500242c0e3df2a0893f))
* add zcode backend client with subprocess, reader-loop routing, and event listener ([af6f54b](https://github.com/william0wang/zcode-acp/commit/af6f54b261a94e29af7fc433679c45696d394629))
* add ZCode session extensions and slash command interception ([bb506bf](https://github.com/william0wang/zcode-acp/commit/bb506bf1b13dda6af73eb782d160b1d5aff3c770))
* adopt backend session titles and extend the busy window for background notification turns ([2cc671e](https://github.com/william0wang/zcode-acp/commit/2cc671e2c06111537e119bafd263605c0ea75167))
* advertise authMethods for ACP registry compatibility ([#8](https://github.com/william0wang/zcode-acp/issues/8)) ([453ee8d](https://github.com/william0wang/zcode-acp/commit/453ee8de4b96ff247025496656b983381c4c5a15))
* align with the open-sourced ZCode backend (compact outcomes, /compact focus, 0.16.9 lock wording) ([#220](https://github.com/william0wang/zcode-acp/issues/220)) ([2527f53](https://github.com/william0wang/zcode-acp/commit/2527f536cc968afae66b2957a8d71f1c3641aa57))
* allow opting out of successful completion status messages ([#313](https://github.com/william0wang/zcode-acp/issues/313)) ([690172a](https://github.com/william0wang/zcode-acp/commit/690172a6e3ecb816a0e562967c2da9e0d321f5a2))
* auto-compact context when token usage exceeds ENV threshold ([#17](https://github.com/william0wang/zcode-acp/issues/17)) ([2408a9a](https://github.com/william0wang/zcode-acp/commit/2408a9a6c3e90bbc0974b8f5fa96b7c77f299332))
* badge background Bash tasks by reusing the launch card ([#23](https://github.com/william0wang/zcode-acp/issues/23)) ([69b0c54](https://github.com/william0wang/zcode-acp/commit/69b0c54f7ca18fddc6ea21e146c29f3f62b8ed09))
* bilingual user strings with ZCODE_ACP_LANG and app locale inheritance (0.16.0) ([#89](https://github.com/william0wang/zcode-acp/issues/89)) ([930a6f2](https://github.com/william0wang/zcode-acp/commit/930a6f2efb79d0aaeb08c18966146f7dcb9d9e24))
* bounded resend for one-shot gateway failures + graceful exhaustion degrade ([8a63196](https://github.com/william0wang/zcode-acp/commit/8a63196ea3f982871b3dfd312164bc33d25a9806))
* bridge-driven auto loop behind /auto with boundary compaction (ADR-0022) ([b4dde43](https://github.com/william0wang/zcode-acp/commit/b4dde43865d233211291b567132c3479d82c382d))
* bridge-side workflow run dismissal with hide-list filtering ([11af5f3](https://github.com/william0wang/zcode-acp/commit/11af5f35cd8590607365e28c194a7f8ee554d1f5))
* bundle zcode-acp-martty 0.3.1-zcode.1 (upstream 0.3.1 sync) ([f8651f2](https://github.com/william0wang/zcode-acp/commit/f8651f27a3ea822197bc54443935339d2b82446e))
* carry turn usage and wall time on the turnState end notification ([bfa3a25](https://github.com/william0wang/zcode-acp/commit/bfa3a25ed0ed96d087de758d54891f21408c9dec))
* choose the initial session mode with ZCODE_ACP_MODE ([#189](https://github.com/william0wang/zcode-acp/issues/189)) ([a1aa2e0](https://github.com/william0wang/zcode-acp/commit/a1aa2e0217386ecabe57d59b33fce0cf783dbea8))
* **cli:** replace in-house REPL with Martty as the TUI frontend (ADR-0020) ([#133](https://github.com/william0wang/zcode-acp/issues/133)) ([67553be](https://github.com/william0wang/zcode-acp/commit/67553beda9c167326e0927580e4bd5ecb1d113b8))
* collapsed context handoff summaries in replay (0.4.0) ([#53](https://github.com/william0wang/zcode-acp/issues/53)) ([b7a1b46](https://github.com/william0wang/zcode-acp/commit/b7a1b46cd98a7bc0f40abec0c67fb11fafaa88f9))
* **config:** maintain all user preferences in the config file ([6bfb1b2](https://github.com/william0wang/zcode-acp/commit/6bfb1b24898e31f763eff8d8f5918e99f5d688d8))
* derive Ollama Cloud quota from the 2026-10 spend analytics API ([730a0bc](https://github.com/william0wang/zcode-acp/commit/730a0bc3e74ac9dbf90231bf074adabefd3025f4))
* dl=1 flag serves file downloads as attachment ([#74](https://github.com/william0wang/zcode-acp/issues/74)) ([056a695](https://github.com/william0wang/zcode-acp/commit/056a695461df5ea1d792e0a5d7190f947fa5e63c))
* drain-gate fast path, subagent status lines, turn stats, mcp health panel ([#221](https://github.com/william0wang/zcode-acp/issues/221)) ([6540ab7](https://github.com/william0wang/zcode-acp/commit/6540ab774788d7e3816b3478761e0b7bc5f5539c))
* drop the TPS dock segment and show Ollama Cloud quota with derived reset times ([83e7bcb](https://github.com/william0wang/zcode-acp/commit/83e7bcbacec46556db57edb044dd8c99f2f9c34c))
* edit provider endpoints, probe model connectivity and expose agent advanced fields from the settings API ([753c824](https://github.com/william0wang/zcode-acp/commit/753c82471f1282aa46705e73c90ccaf56d2b7b15))
* expand a leading ~ in remote.webDir to the home dir ([139ea9b](https://github.com/william0wang/zcode-acp/commit/139ea9bb26dfad5f203679a4afb950ee77bece45))
* expose turn state via replayMeta.turnActive and $zcode/turnState ([d5d866f](https://github.com/william0wang/zcode-acp/commit/d5d866fae0e1d02e36ebd92fa6170c74784dd82a))
* expose ZCode skill/init/plugin commands and friendly-error TUI-only commands ([#18](https://github.com/william0wang/zcode-acp/issues/18)) ([0fde59a](https://github.com/william0wang/zcode-acp/commit/0fde59a51acf0d3eb9803343e79b8dcbb7bd2ce4))
* full dynamic-workflow support with desktop-host-aligned remote gate ([#261](https://github.com/william0wang/zcode-acp/issues/261)) ([6412d0d](https://github.com/william0wang/zcode-acp/commit/6412d0d545bfe81e2d7f582729f8587a383cccd0))
* gate verbose logs behind ZCODE_ACP_DEBUG (quiet by default) ([#6](https://github.com/william0wang/zcode-acp/issues/6)) ([ace1353](https://github.com/william0wang/zcode-acp/commit/ace13532aa63e1419723080c168c04af40818a12))
* **handlers:** /resume slash command adopts a past session into an empty editor thread ([a24084c](https://github.com/william0wang/zcode-acp/commit/a24084c3b125eecdada4f84470fe3df581e8ffcd))
* header-based desktop presence, headless resume, messageId on replayed cards, force close stops running turns ([cfcbc5d](https://github.com/william0wang/zcode-acp/commit/cfcbc5db2200bad01bdf197f772b902926fade58))
* honor ZCODE_HOME for the config and lazy-session store paths ([#187](https://github.com/william0wang/zcode-acp/issues/187)) ([0593488](https://github.com/william0wang/zcode-acp/commit/059348851a85bb9704c2b68eca91c4f1f3a7fbf9))
* HTTP quota and session-status endpoints for remote clients ([#59](https://github.com/william0wang/zcode-acp/issues/59)) ([8b113bf](https://github.com/william0wang/zcode-acp/commit/8b113bf04ae82b79e7f841a107fd67ae879b4764))
* hub close tombstone with auto/user resume intent and orderly serve self-exit ([83f9903](https://github.com/william0wang/zcode-acp/commit/83f9903ea123d0e918cb9cc84352753a77d67516))
* hub Desktop Presence — a connected desktop client incubates new sessions headless (ADR-0016 amendment) ([5a310bd](https://github.com/william0wang/zcode-acp/commit/5a310bd7b3d4ab6b8c2b4b27432e63625a4ac86a))
* hub Desktop Presence — recent-request presence tier and live-bridge reuse (ADR-0033 amendment) ([ee659f4](https://github.com/william0wang/zcode-acp/commit/ee659f4d7ec55f1477f4059ec1a999a6445429b8))
* hub self-decided upgrade check via POST /api/upgrade ([#73](https://github.com/william0wang/zcode-acp/issues/73)) ([6b613a4](https://github.com/william0wang/zcode-acp/commit/6b613a41bb65d6ebd5e800c39da3920f4cfa7b0f))
* implement Bash terminal protocol with 2-notification split and differ sync ([5a133a0](https://github.com/william0wang/zcode-acp/commit/5a133a0de474f067f38850ec157cfe95f7537e9b))
* interactive Ink REPL as bare zcode-acp default (ADR-0007) ([#76](https://github.com/william0wang/zcode-acp/issues/76)) ([d60d077](https://github.com/william0wang/zcode-acp/commit/d60d077e04426e8539e71dd67413eec92446ab44))
* interactive REPL for bare zcode-acp (native-scrollback Ink UI) ([fcb755e](https://github.com/william0wang/zcode-acp/commit/fcb755e50e23f06062c0e63a24cc6501f00d2dda))
* name byte-path file downloads via Content-Disposition ([#72](https://github.com/william0wang/zcode-acp/issues/72)) ([85d8c42](https://github.com/william0wang/zcode-acp/commit/85d8c42fe5d8f330211bdc9746001cce90f5fcf0))
* name the terminal tab "project · topic" for martty-hosted TUI windows ([300aa9c](https://github.com/william0wang/zcode-acp/commit/300aa9c9701e1e0f83487c0cf78d00b283931c2d))
* notify serve-origin clients on remote session close ([387a2c4](https://github.com/william0wang/zcode-acp/commit/387a2c4da30fe334bc503148c435b62ab9f68b70))
* one-shot session titles with remote rename endpoint ([#75](https://github.com/william0wang/zcode-acp/issues/75)) ([cc406de](https://github.com/william0wang/zcode-acp/commit/cc406dedc857b14472ec24cf436d006deeed42a6))
* opt-in macOS Seatbelt sandbox confining agent writes (ADR-0011) ([#88](https://github.com/william0wang/zcode-acp/issues/88)) ([36cab40](https://github.com/william0wang/zcode-acp/commit/36cab40758832ad88cdc0b0d1b6e69fdd946d61a))
* pass dragged images to backend as session/send attachments ([#26](https://github.com/william0wang/zcode-acp/issues/26)) ([30e9abe](https://github.com/william0wang/zcode-acp/commit/30e9abefc53c6802f75c4361ee8bd059d065a69e))
* pass ZCODE_DISALLOWED_TOOLS to the app-server as --disallowed-tools ([#190](https://github.com/william0wang/zcode-acp/issues/190)) ([85ecb4f](https://github.com/william0wang/zcode-acp/commit/85ecb4fa6bf6daecd77efe4bb068864ce6f217e9))
* pin the provider and model with ZCODE_PROVIDER and ZCODE_MODEL ([#188](https://github.com/william0wang/zcode-acp/issues/188)) ([6aa8999](https://github.com/william0wang/zcode-acp/commit/6aa8999f72fe2ca35ed3d4bcf05263754c60ba1c))
* prefer bun &gt;=1.4 (--smol) for bridge and hub processes with node fallback ([#143](https://github.com/william0wang/zcode-acp/issues/143)) ([4f33d34](https://github.com/william0wang/zcode-acp/commit/4f33d349db7414fd63a49d0b1eebcc4ed9dddfaa))
* preserve embedded prompt resources and attachment bytes ([#315](https://github.com/william0wang/zcode-acp/issues/315)) ([44e0c23](https://github.com/william0wang/zcode-acp/commit/44e0c236a3ebff2c129d005692a14839b3f5995c))
* push quota threshold warnings over WeCom ([9a68bd9](https://github.com/william0wang/zcode-acp/commit/9a68bd927b9e64d9f2adb3bce38eda8c44bd6803))
* push workflow stage digests over WeCom ([9367454](https://github.com/william0wang/zcode-acp/commit/9367454592bdf19f4e3bfcd2707cc0280b8c0613)), closes [#294](https://github.com/william0wang/zcode-acp/issues/294)
* quit the REPL on bare exit/quit/q without slash ([#100](https://github.com/william0wang/zcode-acp/issues/100)) ([a93987c](https://github.com/william0wang/zcode-acp/commit/a93987c1dc371e1b2d3f10fb5cf3033baf5a9e17))
* **quota:** add Opencode Go monthly window and reset times to the TUI quota dock ([d322fca](https://github.com/william0wang/zcode-acp/commit/d322fcaaa81f14bcf6e47b3f79a621dfeac3ecdd))
* re-send undecided interaction requests to reconnected remote clients ([#64](https://github.com/william0wang/zcode-acp/issues/64)) ([7342c68](https://github.com/william0wang/zcode-acp/commit/7342c68032bfa77b95b97cbc39eeb2faf2e4f1fe))
* recover auto-mode turns from backend-lost failures (respawn + reload + retry) ([e9ca946](https://github.com/william0wang/zcode-acp/commit/e9ca946f900b4678db5138ba5f3e50f7b2bacbf6))
* remote access for mobile clients via zcode-acp-hub ([#49](https://github.com/william0wang/zcode-acp/issues/49)) ([59c5bbb](https://github.com/william0wang/zcode-acp/commit/59c5bbb02606ec5a507fe9fb5bc193bd197a0497))
* remote file access, running-scoped discovery, replay collapse, release 0.7.0 ([#56](https://github.com/william0wang/zcode-acp/issues/56)) ([c0cea08](https://github.com/william0wang/zcode-acp/commit/c0cea0877bfe55dad23ed437cae82ef8fa4e6f3d))
* remote session close, release 0.9.0 ([#61](https://github.com/william0wang/zcode-acp/issues/61)) ([f1f8b7c](https://github.com/william0wang/zcode-acp/commit/f1f8b7c595236ffea9eba7916fab436196b1db1a))
* remote session-create via known projects and headless serve bridges (ADR-0014) ([#92](https://github.com/william0wang/zcode-acp/issues/92)) ([6956442](https://github.com/william0wang/zcode-acp/commit/69564427f8494bfce72456e348bbdbfffa335649))
* **remote:** hub staleness detection via dist content fingerprint with automatic upgrade pokes ([#157](https://github.com/william0wang/zcode-acp/issues/157)) ([7e592d5](https://github.com/william0wang/zcode-acp/commit/7e592d55ee5ca5ad25bfcd3849956ee09a715b23))
* **remote:** launch Ghostty TUI via AppleScript new tab, bypassing its -e confirm gate ([229da20](https://github.com/william0wang/zcode-acp/commit/229da208887c16cbfa2ddd29910d39941d53ae98))
* **remote:** name the resumed TUI tab after the conversation ([#137](https://github.com/william0wang/zcode-acp/issues/137)) ([eaa0e5a](https://github.com/william0wang/zcode-acp/commit/eaa0e5ad6ca0361603c9d8856927b07d385e5753))
* **remote:** ordered terminal preference list with chained fallback ([#161](https://github.com/william0wang/zcode-acp/issues/161)) ([04fbf42](https://github.com/william0wang/zcode-acp/commit/04fbf42de76e6dea425b1c4bf814628bf4bc1b41))
* **remote:** per-project session history and terminal-REPL session-create (ADR-0015, ADR-0016) ([#111](https://github.com/william0wang/zcode-acp/issues/111)) ([95bd694](https://github.com/william0wang/zcode-acp/commit/95bd694d2c1a910dd8e9cdaef05b240e82aa0db1))
* **remote:** real session close (backend eviction) and instance shutdown route ([5e457a0](https://github.com/william0wang/zcode-acp/commit/5e457a032185e068f98d70c7b6ff25705c43b4bc))
* **remote:** show phone-created empty sessions in the active list while their CLI bridge lives ([9d19d3e](https://github.com/william0wang/zcode-acp/commit/9d19d3e616e85f9db2aae6b7caa3d4e56895989f))
* **remote:** show resumed history immediately in the booting TUI ([#135](https://github.com/william0wang/zcode-acp/issues/135)) ([52592e9](https://github.com/william0wang/zcode-acp/commit/52592e9bad0de37cd188f0b07aace4b1d8a73bff))
* **remote:** terminal-REPL session-resume and executing-session listing exclusion (ADR-0017) ([#116](https://github.com/william0wang/zcode-acp/issues/116)) ([f9440eb](https://github.com/william0wang/zcode-acp/commit/f9440eb2ac79b1bdb2eeda8376a3e16f07da2c2f))
* **remote:** terminate serve-origin CLI on last close and list skill commands per client ([#159](https://github.com/william0wang/zcode-acp/issues/159)) ([a728a5c](https://github.com/william0wang/zcode-acp/commit/a728a5c7eb0b1f30db681416e39f3fb4cf2207e3))
* REPL attaches to live sessions through the hub; fix plan-approval and replay visibility in the CLI ([#119](https://github.com/william0wang/zcode-acp/issues/119)) ([cbd6a7a](https://github.com/william0wang/zcode-acp/commit/cbd6a7a400a93abdab9e1186ea32e168efd33be2))
* REPL prompt history, paste newline folding, and /new session swap ([#84](https://github.com/william0wang/zcode-acp/issues/84)) ([4a408f0](https://github.com/william0wang/zcode-acp/commit/4a408f03475ce2283abd3a14c8e9dff390a4b909))
* revamp elicitation forms for free-text input ([#30](https://github.com/william0wang/zcode-acp/issues/30)) ([4b3b15e](https://github.com/william0wang/zcode-acp/commit/4b3b15e8ed8fa592cf4526e751b0362e438583b8))
* revive soft-deleted projects when reopened from CLI or editor ([#285](https://github.com/william0wang/zcode-acp/issues/285)) ([8f44790](https://github.com/william0wang/zcode-acp/commit/8f4479080c0f1cda516d1c66b6f37134a1196973))
* route WeCom push through an optional static-IP relay ([3ca2e77](https://github.com/william0wang/zcode-acp/commit/3ca2e773d7738f9e0488805672a4bf249e321f6d))
* run-session aliases on journal rows, session workflowActivity and list-change broadcast ([ca67c92](https://github.com/william0wang/zcode-acp/commit/ca67c924007310ba934b31746a575212f13fce0a))
* scaffold zcode-acp-server with stdio ACP wiring and initialize handler ([501a71f](https://github.com/william0wang/zcode-acp/commit/501a71ff472880cad54cceab301d244a2ac66652))
* serve machine system stats from the hub (/api/system-stats) ([f7e610d](https://github.com/william0wang/zcode-acp/commit/f7e610d9ccba7b95fc2ecb7ef8b2cacaca148789))
* serve machine-level workflow overview from the hub ([36c44a4](https://github.com/william0wang/zcode-acp/commit/36c44a4816aa24399a0e9c904cdc0f90320e0894))
* serve recently finished runs from the workflow overview ([3d5e226](https://github.com/william0wang/zcode-acp/commit/3d5e226d74a6723d8ed2561c505ad69099856a37))
* serve the web client same-origin from the hub via remote.webDir ([9fb2e01](https://github.com/william0wang/zcode-acp/commit/9fb2e016264c04ed9683d367fdaacec1ba74689a))
* session-scoped always-allow for workflow approvals, run stop route and faster permission push watchdog ([f1fe33a](https://github.com/william0wang/zcode-acp/commit/f1fe33ad3f8296020de52af50dd9e2327fe971be))
* settings API for ZCode configuration management ([#238](https://github.com/william0wang/zcode-acp/issues/238)) ([3f6ef1b](https://github.com/william0wang/zcode-acp/commit/3f6ef1b0a9004dcedae1fa7718bc1506e18fa236))
* show CLIProxy quota as pool-wide 5h/week aggregates ([e0a06b9](https://github.com/william0wang/zcode-acp/commit/e0a06b99c25eb943f974a31e31ce160e3fef9835))
* show tool input details in permission popups and route plan approval through elicitation forms ([c7cb6c3](https://github.com/william0wang/zcode-acp/commit/c7cb6c3c7375debb1d751963bfb70b2bd11c4193))
* support custom model providers and fix model switching for new backend ([#27](https://github.com/william0wang/zcode-acp/issues/27)) ([1b941c8](https://github.com/william0wang/zcode-acp/commit/1b941c8ae5e35dc8fa8f7ad7f0169f287ec734f9))
* sync sub-agent and background task events to ACP client ([#21](https://github.com/william0wang/zcode-acp/issues/21)) ([b18487e](https://github.com/william0wang/zcode-acp/commit/b18487e56260480be7a37d35a5bf0dc5010dab8a))
* **tui:** condense replayed tool records to the most recent turns in the CLI resume replay ([0ee1064](https://github.com/william0wang/zcode-acp/commit/0ee10641112c863011a8afca9ad9977d7bdbf503))
* **tui:** resident quota dock + project-bound terminal incubation ([#139](https://github.com/william0wang/zcode-acp/issues/139)) ([f086c51](https://github.com/william0wang/zcode-acp/commit/f086c5183df49a207fd478c96fa7c237b3a98232))
* wait out quota exhaustion and continue automatically ([#297](https://github.com/william0wang/zcode-acp/issues/297)) ([6b18ebf](https://github.com/william0wang/zcode-acp/commit/6b18ebfeede58eba7d572da89e5428af1d126c78))
* workflow-gate switch, unanswered-ask push, and project/session soft delete ([#277](https://github.com/william0wang/zcode-acp/issues/277)) ([3f542de](https://github.com/william0wang/zcode-acp/commit/3f542de28f1ddd8a4093dc5bb3c47815144607ad))


### Bug Fixes

* abort AskUserQuestion popup loop on turn cancel or timeout ([#22](https://github.com/william0wang/zcode-acp/issues/22)) ([2d2aee1](https://github.com/william0wang/zcode-acp/commit/2d2aee1d9d62698382fac16f005add0ce83c3c8e))
* **acp:** per-kind replay dedup so GLM thinking reaches the client ([#167](https://github.com/william0wang/zcode-acp/issues/167)) ([b145029](https://github.com/william0wang/zcode-acp/commit/b145029f046f57579ce8aca2c8944052b309867c))
* advertise new sessions at first turn start, not after it completes ([#57](https://github.com/william0wang/zcode-acp/issues/57)) ([7e6b0d7](https://github.com/william0wang/zcode-acp/commit/7e6b0d7e9d465ce7faa31fd285b2c32f9f9371f4))
* advertise the configured initial mode for pending sessions ([84b9687](https://github.com/william0wang/zcode-acp/commit/84b96871672087d52f1791d774ec016db874840a))
* align permission replies, turn terminals, model lists and backend layout with 0.16.9 ([#234](https://github.com/william0wang/zcode-acp/issues/234)) ([4f8b41f](https://github.com/william0wang/zcode-acp/commit/4f8b41f464054af73d41d922b42bbc60f5d31ec6))
* allow pty allocation under the Seatbelt sandbox and surface EPERM denials ([#130](https://github.com/william0wang/zcode-acp/issues/130)) ([aab355b](https://github.com/william0wang/zcode-acp/commit/aab355b14d50e5e473419891ca5c6351aaaec262))
* allowlist the hub relaunch plist env and write it 0600 ([#309](https://github.com/william0wang/zcode-acp/issues/309)) ([2a7f2b4](https://github.com/william0wang/zcode-acp/commit/2a7f2b4ed2b1deaccc4940ff96e13b5844fcd2c4))
* always replay the current todo list on session/load ([#71](https://github.com/william0wang/zcode-acp/issues/71)) ([d998268](https://github.com/william0wang/zcode-acp/commit/d9982689b2749f80c1e725c57d04c57308bad76f))
* answer a refused settings write with 400 instead of the retry-forever 504 ([#240](https://github.com/william0wang/zcode-acp/issues/240)) ([774bdcc](https://github.com/william0wang/zcode-acp/commit/774bdcce5586fcf463aba32dc8dac15f66f39851))
* answer provider runtime headers at arrival so compact turns survive ([45a7f01](https://github.com/william0wang/zcode-acp/commit/45a7f014dbeed17817d7f80b69ddd534e74749ee))
* answer provider runtime headers with the coding-plan API key so GLM turns run ([ce3bdec](https://github.com/william0wang/zcode-acp/commit/ce3bdec14cd9f17090ca46a8ca00d235e2e144ce))
* architecture review quick wins (settle-once, hub, config lookup, turn-idle grace) ([#66](https://github.com/william0wang/zcode-acp/issues/66)) ([6a3e81f](https://github.com/william0wang/zcode-acp/commit/6a3e81f0da7eb8a7dd34486e4ad2eac7119d93b7))
* attach dummy exit listeners before the shutdown kill to close a linux race ([5ae87ac](https://github.com/william0wang/zcode-acp/commit/5ae87ac3dc2e7c599c8357e5087e4bc381026ef0))
* attribute internal turns by turnId, filter unusable providers, shorten terminal fallback ([#163](https://github.com/william0wang/zcode-acp/issues/163)) ([1ee5163](https://github.com/william0wang/zcode-acp/commit/1ee51638b0697638b3b50897afb3a6c8ae1d8262))
* bound stale running turn recovery (rebased) ([#85](https://github.com/william0wang/zcode-acp/issues/85)) ([4179870](https://github.com/william0wang/zcode-acp/commit/41798705b7ae86d0380766a6d386436cec5b6e74))
* bound turn-internal history reads and harden the settle watermark ([9f5a76c](https://github.com/william0wang/zcode-acp/commit/9f5a76cd394979d797503ef278bcdb005c902691))
* broadcast extension settings switches to every attached client ([e005045](https://github.com/william0wang/zcode-acp/commit/e0050450f904b9155bf26c97870062a961c5ddfd))
* broadcast turn lifecycle state so attach-only clients clear running and flush queued prompts ([ceb6d7f](https://github.com/william0wang/zcode-acp/commit/ceb6d7f378044d474b30d6f0022045137af8634b))
* cancel session and binary drag-drop ([#39](https://github.com/william0wang/zcode-acp/issues/39)) ([a8ab2e3](https://github.com/william0wang/zcode-acp/commit/a8ab2e386d03ef8caea5d6205c42abdd3200a386))
* cancel-then-send hang, turn contamination, abort storm, and thought-level root cause ([#48](https://github.com/william0wang/zcode-acp/issues/48)) ([561f4f5](https://github.com/william0wang/zcode-acp/commit/561f4f5a148327a3a5ff9936dd0b5317864b2a90))
* carry the backend assistantMessageId onto streamed text and reasoning chunks ([#186](https://github.com/william0wang/zcode-acp/issues/186)) ([d346fcf](https://github.com/william0wang/zcode-acp/commit/d346fcf25a6afdc3e489124c5d80f1b1dded633a))
* carry the TUI stats dock filter into hub-incubated windows ([#227](https://github.com/william0wang/zcode-acp/issues/227)) ([d10e521](https://github.com/william0wang/zcode-acp/commit/d10e5219a1719dcae71f7890ba04814ee60ab4e0))
* carry ZCODE_DISALLOWED_TOOLS as toolDenylist on session create/resume ([#340](https://github.com/william0wang/zcode-acp/issues/340)) ([e4462f1](https://github.com/william0wang/zcode-acp/commit/e4462f165f65d6711831b9c91e6f1e1a90c8c758))
* compact/goal lock-wait unit bug + backend stdin error handling ([#4](https://github.com/william0wang/zcode-acp/issues/4)) ([44d685e](https://github.com/william0wang/zcode-acp/commit/44d685e945c77953de7ecf404fbf4527b65280ee))
* create tool cards when scheduled events are missing ([#82](https://github.com/william0wang/zcode-acp/issues/82)) ([a6420bd](https://github.com/william0wang/zcode-acp/commit/a6420bd57ac3cba8eb46c6965689604f77532988))
* decline Start Plan provider runtime headers with a clear reason ([#128](https://github.com/william0wang/zcode-acp/issues/128)) ([f7d6253](https://github.com/william0wang/zcode-acp/commit/f7d6253a83653d86f628b60e2867775a6949d0a2))
* dedupe quota threshold pushes across hub and bridge processes ([0a624b2](https://github.com/william0wang/zcode-acp/commit/0a624b297808085167b5d27a7e3513cbd74d490e))
* default-allow well-known system temp trees in the sandbox ([#105](https://github.com/william0wang/zcode-acp/issues/105)) ([161de73](https://github.com/william0wang/zcode-acp/commit/161de73f71c61bedc46a2ae4fa8c2c55da6b9d60))
* derive the account-to-config provider id mapping without the bundled table ([2b2fc7b](https://github.com/william0wang/zcode-acp/commit/2b2fc7b363478763d2d51f99c0dd13288ced6c5d))
* derive the pending-session current model from the enabled provider ([#47](https://github.com/william0wang/zcode-acp/issues/47)) ([2e364dd](https://github.com/william0wang/zcode-acp/commit/2e364dd7f9cca23cd79b6d7cdf05dce8ec41971b))
* disable Happy Eyeballs for the zcode launch so slow-edge networks connect ([#182](https://github.com/william0wang/zcode-acp/issues/182)) ([2d1496f](https://github.com/william0wang/zcode-acp/commit/2d1496fbb2676b2eab7211a790432242fae96ad3))
* disallow unservable Cron tools by default and record in-flight background tasks on shutdown ([#192](https://github.com/william0wang/zcode-acp/issues/192), [#194](https://github.com/william0wang/zcode-acp/issues/194)) ([444d13f](https://github.com/william0wang/zcode-acp/commit/444d13ff1b4c0bbbe9f1c5627327c67115e69ac5))
* disambiguate colliding builtin model ids in configOptions ([#175](https://github.com/william0wang/zcode-acp/issues/175)) ([c1bb059](https://github.com/william0wang/zcode-acp/commit/c1bb0597c50f8918f42a5b8f4555054ba0bd01f7))
* **dispatch:** keep the turn success status line off editor clients by default ([#319](https://github.com/william0wang/zcode-acp/issues/319)) ([ce1410e](https://github.com/william0wang/zcode-acp/commit/ce1410e129a1b92f5ef12e8db9f0eefdda5f7642))
* dual-emit turnState under the ACP-reserved _zcode name ([#311](https://github.com/william0wang/zcode-acp/issues/311)) ([9b86e51](https://github.com/william0wang/zcode-acp/commit/9b86e513dd35d4f2a54ea9023b157edd59988948))
* effort picker shows the switched model's levels (zcode-acp-martty 0.2.39-zcode.6) ([bff817e](https://github.com/william0wang/zcode-acp/commit/bff817e4fd392b17c429304e04a334269857b998))
* emit turnState running:false on boot-resume trigger and early returns ([#249](https://github.com/william0wang/zcode-acp/issues/249)) ([a22d206](https://github.com/william0wang/zcode-acp/commit/a22d2064d77bca74261c2aae7520b9d3867ecd52))
* empty locale preference, BOM settings, zh-machine test pins (0.16.2) ([#91](https://github.com/william0wang/zcode-acp/issues/91)) ([36570c6](https://github.com/william0wang/zcode-acp/commit/36570c6f08db49dde1090d7ddb2994dde7ec971e))
* flatten todoGroups list and make interaction requests cancel-aware ([0582d87](https://github.com/william0wang/zcode-acp/commit/0582d87b6220425c7db4cb90261970cf5924f2b8))
* forward ACP session mcpServers to the backend's session create/resume ([#43](https://github.com/william0wang/zcode-acp/issues/43)) ([767224c](https://github.com/william0wang/zcode-acp/commit/767224cff1234e8e81d67c584d172f7a48fa2356))
* forward authoritative progress during silent turns ([#110](https://github.com/william0wang/zcode-acp/issues/110)) ([4ceff1e](https://github.com/william0wang/zcode-acp/commit/4ceff1e573b54a4d875bf0a4d8ef52e50805e5cd))
* gate plan-approval elicitation form to martty so editors keep markdown popups ([0542935](https://github.com/william0wang/zcode-acp/commit/0542935e210f59e683c50fe9c35a024039acab51))
* gate the guarded create-fallback on the mode actually sent ([bf730c3](https://github.com/william0wang/zcode-acp/commit/bf730c3ed897bc628b960eaa3b3518758fba4343))
* give remotely-spawned processes the login shell's environment and the project cwd ([#242](https://github.com/william0wang/zcode-acp/issues/242)) ([2f645c4](https://github.com/william0wang/zcode-acp/commit/2f645c41ee4dc4821e98c114753ed6ae3dc03f05))
* **goals:** route /goal through the bridge-driven loop so clients see goal progress ([#181](https://github.com/william0wang/zcode-acp/issues/181)) ([357b1e0](https://github.com/william0wang/zcode-acp/commit/357b1e086b18b094b5d229f267eb9d6e575fd92f))
* guard compaction turns from stops and scope the runtime-headers responder ([7ec703b](https://github.com/william0wang/zcode-acp/commit/7ec703b92b4afcbbda2715bc971190be2be34419))
* guard replay reads against mid-hydration prefixes across backend respawns ([#301](https://github.com/william0wang/zcode-acp/issues/301)) ([a09fd43](https://github.com/william0wang/zcode-acp/commit/a09fd4387dfd622f510de7214f85cdfc967d6422))
* **handlers:** never TTL-prune materialized lazy aliases; distinct evicted-session error ([#150](https://github.com/william0wang/zcode-acp/issues/150)) ([21b0b29](https://github.com/william0wang/zcode-acp/commit/21b0b29f267233bd79e0a4379441b241258f2609))
* **handlers:** session-scoped /resume elicitation and atomic lazy-alias store ([#148](https://github.com/william0wang/zcode-acp/issues/148)) ([a45d82b](https://github.com/william0wang/zcode-acp/commit/a45d82b456f6e9bee7ec36f3ad503445cc94a80a))
* harden compaction stop guard and dead-reader settle from cross review ([34e9da1](https://github.com/william0wang/zcode-acp/commit/34e9da1f4ae0ced2a1b5f0cd8720406e5688b99d))
* harden slash-command push and tasks-index sync against transient failures ([#25](https://github.com/william0wang/zcode-acp/issues/25)) ([7339fad](https://github.com/william0wang/zcode-acp/commit/7339fadd9edc0bb7c34a03eed9771031b5503b6e))
* harden the last two days of changes (review follow-ups) ([#253](https://github.com/william0wang/zcode-acp/issues/253)) ([05e8028](https://github.com/william0wang/zcode-acp/commit/05e802828a3d4c3f5d50676e2e20426bd8f25f69))
* heartbeat-probe session availability, release 0.5.1 ([#55](https://github.com/william0wang/zcode-acp/issues/55)) ([a04e360](https://github.com/william0wang/zcode-acp/commit/a04e360a91e61d12d41d606d5c62a7edd153bf32))
* hide archived-only projects, label interaction pushes, follow plan mode ([#281](https://github.com/william0wang/zcode-acp/issues/281)) ([9f66a24](https://github.com/william0wang/zcode-acp/commit/9f66a24c6151999768a1a23a727641e420f61509))
* hold prompts during auto-compact instead of rejecting them ([#244](https://github.com/william0wang/zcode-acp/issues/244)) ([c5cbac1](https://github.com/william0wang/zcode-acp/commit/c5cbac13942327e40af80bac8f2f1d665aa7291f))
* hold replay batch guard across the history fetch so live turns queue behind replay ([0bf6790](https://github.com/william0wang/zcode-acp/commit/0bf6790a80b3740c6f836a6546ad0cab78e208c1))
* hold sandbox allow asks through the interaction funnel instead of a 120s timeout ([ff4567d](https://github.com/william0wang/zcode-acp/commit/ff4567d7b957561308ee73ef532ed7d3aa561b8f))
* **hub:** self-relaunch outside the sandbox via launchd when born wrapped ([#114](https://github.com/william0wang/zcode-acp/issues/114)) ([eac374f](https://github.com/william0wang/zcode-acp/commit/eac374fc481f943ed9ea6e904c0196a392f26440))
* i18n cross-review follow-ups (startup crash, cache bust, coverage gaps) (0.16.1) ([#90](https://github.com/william0wang/zcode-acp/issues/90)) ([13f37da](https://github.com/william0wang/zcode-acp/commit/13f37dae0aa2ff38e1e7d7014a1c5b874b85f8e0))
* implement authenticate and read manual coding-plan keys from provider_config ([#344](https://github.com/william0wang/zcode-acp/issues/344)) ([4a88f58](https://github.com/william0wang/zcode-acp/commit/4a88f58985251587081305fdd08d04530eee7171))
* inject both provider-config env vars so the 3.12+ CLI uses the bundled table verbatim ([b0ecb89](https://github.com/william0wang/zcode-acp/commit/b0ecb8926860c1ee70a0f6f14aa1d2fc020f346f)), closes [#202](https://github.com/william0wang/zcode-acp/issues/202)
* inject ZCODE_BUILTIN_PROVIDER_CONFIG_FILE for bundled CLI launches ([8293b7c](https://github.com/william0wang/zcode-acp/commit/8293b7c4c3c8210e779a4f894018a8c5760010b6))
* isolate stalled client sends in broadcast so one dead link cannot silence others ([b76fd3f](https://github.com/william0wang/zcode-acp/commit/b76fd3fb74a8249a04fb90bb39633f42f63beaab))
* keep active tools alive past stale freeze ([#122](https://github.com/william0wang/zcode-acp/issues/122)) ([5a5d201](https://github.com/william0wang/zcode-acp/commit/5a5d201af7de67161383487ba3046d89be632610))
* keep an auto session/load from resurrecting a remotely closed session ([7e8ab77](https://github.com/william0wang/zcode-acp/commit/7e8ab7748ffa19192cce242d1e570c5191a90cac))
* keep the hub heartbeat off the discovery refresh and name instances in rejection logs ([6e26ace](https://github.com/william0wang/zcode-acp/commit/6e26acea6f3289fbfb43ba9db485a9c72b413de6))
* keep the tail of long paths in permission popup titles ([7be5350](https://github.com/william0wang/zcode-acp/commit/7be53509f65e8bd97550b1ca0a89cfe0b205ab12))
* key stall termination on read watermark, not prompt lock (0.14.3) ([#86](https://github.com/william0wang/zcode-acp/issues/86)) ([ca7a739](https://github.com/william0wang/zcode-acp/commit/ca7a739c671e5075db4fd4ff1e5c3609c2de3596))
* make Ghostty TUI tabs auto-close on exit and start in the project directory ([#283](https://github.com/william0wang/zcode-acp/issues/283)) ([821c401](https://github.com/william0wang/zcode-acp/commit/821c4019de670c750765f0eb1a91c9e4e3439016))
* make session file roots backend-authoritative, never trust client cwd ([#70](https://github.com/william0wang/zcode-acp/issues/70)) ([d42485c](https://github.com/william0wang/zcode-acp/commit/d42485c2f7bf03b9b9622aff0bdba78a939683f7))
* make the cliproxy quota card work against real antigravity accounts ([32f3014](https://github.com/william0wang/zcode-acp/commit/32f3014ca0ecdad1d7743bc12bc7368e34ba42d9))
* make the sandbox allow loop own turn pacing (freeze, hold, unattended timeout) ([71c6e6d](https://github.com/william0wang/zcode-acp/commit/71c6e6d0bd8474e22fd78c39480f5fe3ac6044af))
* **mcp:** advertise http MCP support so clients mount http servers ([c7949ec](https://github.com/william0wang/zcode-acp/commit/c7949ec4149c1b63cba09cf00605ed6dcb1ba57d)), closes [#180](https://github.com/william0wang/zcode-acp/issues/180)
* merge desktop provider_config.json models into the dropdown ([7a24f36](https://github.com/william0wang/zcode-acp/commit/7a24f3637d90b3d03c0cb2265c0499ae0b6da126))
* mode UI update on slash command and prompt-lock leak on stop ([32b5a34](https://github.com/william0wang/zcode-acp/commit/32b5a344d4a74efc674057b959fc630aa6391c10))
* name the bridge plan's model in App task rows ([#343](https://github.com/william0wang/zcode-acp/issues/343)) ([0a0913d](https://github.com/william0wang/zcode-acp/commit/0a0913d847b63dd9d9753694b454c9b1f80d3738))
* normalize account/builtin provider spellings in the resume model repair ([#270](https://github.com/william0wang/zcode-acp/issues/270)) ([e6ea04f](https://github.com/william0wang/zcode-acp/commit/e6ea04fe526a8ff4b4c998e8d2308a9771e213e8))
* normalize permission option kind and recognize all allow optionIds ([#5](https://github.com/william0wang/zcode-acp/issues/5)) ([5f178a6](https://github.com/william0wang/zcode-acp/commit/5f178a6543cfeddc1f77a1d04ee6247ce9d304dc))
* ollama monthly percent uses billing-period spend, not rolling 30d ([7f8725a](https://github.com/william0wang/zcode-acp/commit/7f8725a1d092420a7a21c0b3adba832ecc3ac648))
* persist remote-close retirement so a respawned serve bridge cannot resurrect a closed session ([19530c2](https://github.com/william0wang/zcode-acp/commit/19530c2a61d30c8bea225e84f284acb2fa8da94c))
* pin the zcode dns lookup to ipv4first so localhost ipv4 providers connect ([522cd89](https://github.com/william0wang/zcode-acp/commit/522cd8970ddb077491dd847cd83b47f557588ba3))
* plan todos re-check after async backend write, release 0.11.2 ([#68](https://github.com/william0wang/zcode-acp/issues/68)) ([449e59d](https://github.com/william0wang/zcode-acp/commit/449e59d264969ee39d5f32a1c69d7353db2e8792))
* pollEvent zombie waiter, async close reap, turn cancel reference, differ.diff at completion, Edit/Write diff dispatch, stable signatures ([dc2e1b3](https://github.com/william0wang/zcode-acp/commit/dc2e1b37d1d727703ad5b921fae317177fd87ced))
* preempt in-flight turn when a new prompt arrives without cancel ([#2](https://github.com/william0wang/zcode-acp/issues/2)) ([ecf30a4](https://github.com/william0wang/zcode-acp/commit/ecf30a4a8d669d461a3edb3faca9e7cfb8a43fac))
* prefer the configured model context window over the backend's placeholder in usage_update ([41d719a](https://github.com/william0wang/zcode-acp/commit/41d719aa41802f0db64458d16022aa3dabcaf9f9))
* preserve provider bootstrap paths without a personal table ([#314](https://github.com/william0wang/zcode-acp/issues/314)) ([89e54da](https://github.com/william0wang/zcode-acp/commit/89e54dad051da537622e11597b8b9c5505a8c82a))
* preserve structured quota failures over acp ([#78](https://github.com/william0wang/zcode-acp/issues/78)) ([e053b97](https://github.com/william0wang/zcode-acp/commit/e053b979df70bd20ba535b01aea6904ec4c08dc9))
* push the account provider snapshot and use the 3.12+ setModel shape so coding-plan models switch ([80ad523](https://github.com/william0wang/zcode-acp/commit/80ad523d42bea857bf920f9c4fe223b17f653b57))
* push TODO list updates on tool completion instead of waiting ([#20](https://github.com/william0wang/zcode-acp/issues/20)) ([4c068b7](https://github.com/william0wang/zcode-acp/commit/4c068b70bb21fd18f401e9a08e44c409fb043bac))
* **quota:** migrate opencode go to the console status API ([5b4966b](https://github.com/william0wang/zcode-acp/commit/5b4966bf9cc9b8844fb721c5ff5ad254834a6339))
* raise remote endpoint test timeouts to survive parallel-suite load ([0079694](https://github.com/william0wang/zcode-acp/commit/0079694f9af4fd9207cb363335f629f5bca6f471))
* re-assert remembered model choice after resume to stop silent reverts ([#223](https://github.com/william0wang/zcode-acp/issues/223)) ([87f6189](https://github.com/william0wang/zcode-acp/commit/87f6189d2950364ba29a2e0f6344c959e565ae7f))
* re-send client mcpServers on every backend session load ([#193](https://github.com/william0wang/zcode-acp/issues/193)) ([90ccc13](https://github.com/william0wang/zcode-acp/commit/90ccc138f89400cfdae86c10eb710d0e7c0c2156))
* re-settle hydration on capped resumes and mark load_earlier pages ([52914c3](https://github.com/william0wang/zcode-acp/commit/52914c3e03e8028a1f694cd152ed8e30a69bf8ee))
* read turnId from the event envelope so turn attribution works on 0.16.9 ([#232](https://github.com/william0wang/zcode-acp/issues/232)) ([d4dcc3f](https://github.com/william0wang/zcode-acp/commit/d4dcc3f9465d45204d8db616c8028023d97118b6))
* reannounce sendReply, stdin/backend shutdown triggers, thought metadata, config response, usage fallback ([c65560c](https://github.com/william0wang/zcode-acp/commit/c65560c16312117b8d5c36c047b7a7557e861932))
* reconcile session mode immediately for PlanMode ([#32](https://github.com/william0wang/zcode-acp/issues/32)) ([7182764](https://github.com/william0wang/zcode-acp/commit/7182764609c8d5dcdd9176aa3a7e65d009ba5626))
* recover model switches from stale reasoning-level sources with a level ladder ([c8ec1ec](https://github.com/william0wang/zcode-acp/commit/c8ec1ec597ed19883380903981e7ea4ad0763e56))
* recover sandbox continuation cold starts and stream REPL tool output ([#98](https://github.com/william0wang/zcode-acp/issues/98)) ([82b92c5](https://github.com/william0wang/zcode-acp/commit/82b92c5fd0cbd8b4d2957f168ffff552d46afac2))
* refuse workflow routes under an explicit disabled gate override ([#279](https://github.com/william0wang/zcode-acp/issues/279)) ([92cd6f3](https://github.com/william0wang/zcode-acp/commit/92cd6f314ddf19136a97373138832544c203d549))
* **registry:** skip providers with zero models in provider registry ([#102](https://github.com/william0wang/zcode-acp/issues/102)) ([25fa4f4](https://github.com/william0wang/zcode-acp/commit/25fa4f4b85fa8e47ea757d14da3d70d90a3e36a9))
* reject prompts during auto-compact instead of queuing behind the lock ([81fed9e](https://github.com/william0wang/zcode-acp/commit/81fed9e6473156781eafe6cbbeebacfa47bf9d5a))
* remember slash model switches, target /resume replay, arbitrate choices across aliases ([#230](https://github.com/william0wang/zcode-acp/issues/230)) ([3fc37ab](https://github.com/william0wang/zcode-acp/commit/3fc37ab54eb6bb00015cd6954115ad7ad1a3de2e))
* remote session discovery gating and empty replay on remote open (0.3.1) ([#51](https://github.com/william0wang/zcode-acp/issues/51)) ([fecc9fc](https://github.com/william0wang/zcode-acp/commit/fecc9fcd11d5da8270ac9b208e4a5592cc4cdca3))
* **remote:** bind create TUI to the shared session; quota dock fixes ([#145](https://github.com/william0wang/zcode-acp/issues/145)) ([a613384](https://github.com/william0wang/zcode-acp/commit/a61338497c595fe8eae9ed153963c97f006a90cd))
* **remote:** keep Ghostty tab incubation alive on a locked screen ([28bb8f7](https://github.com/william0wang/zcode-acp/commit/28bb8f7bac6ebf32ef022ee92b966b956cb69d86))
* **remote:** session-create always incubates a visible terminal REPL (ADR-0016 amendment) ([#124](https://github.com/william0wang/zcode-acp/issues/124)) ([8f8ff61](https://github.com/william0wang/zcode-acp/commit/8f8ff61d2972c5507dc03871ae5897b920037f7d))
* **remote:** tear the whole TUI tree down on instance shutdown ([f776da0](https://github.com/william0wang/zcode-acp/commit/f776da088c0b216bf392ee21e6ced7d799d2b785))
* replay prose-less tool messages id-less so adjacent calls coalesce after resume ([c445979](https://github.com/william0wang/zcode-acp/commit/c445979bb90694f8a669ff30a9e5fb50ecfa2d83))
* replay targeting + model-choice hardening ([#225](https://github.com/william0wang/zcode-acp/issues/225)) ([f7628eb](https://github.com/william0wang/zcode-acp/commit/f7628eb77dfe1b73b851ecb560c8904251094cc5))
* replay tool cards under the store's real callId so live updates can patch them ([f213c15](https://github.com/william0wang/zcode-acp/commit/f213c150c8c253d3e82ab376ff5f58edbae1c75c))
* report cache-exclusive inputTokens in turn usage for correct cache hit rate ([056574a](https://github.com/william0wang/zcode-acp/commit/056574a86bcb725da77e218de9d130218f765596))
* report context occupancy only in usage_update, never cumulative tokens ([#257](https://github.com/william0wang/zcode-acp/issues/257)) ([11c3688](https://github.com/william0wang/zcode-acp/commit/11c36885608a556fa8daa939e445f1a94eb24296)), closes [#228](https://github.com/william0wang/zcode-acp/issues/228)
* report the auto-compact window as busy so held prompts stay visible ([#247](https://github.com/william0wang/zcode-acp/issues/247)) ([cb496f7](https://github.com/william0wang/zcode-acp/commit/cb496f790fb8af75936d5eed0f07626134871d2e))
* report the manual /compact window as busy so prompts queue instead of erroring ([#255](https://github.com/william0wang/zcode-acp/issues/255)) ([58fbbe5](https://github.com/william0wang/zcode-acp/commit/58fbbe548349b2cc2ebc0bd4e0826662a9b541a6))
* require sustained probe failure before pruning a hub instance ([ea918c5](https://github.com/william0wang/zcode-acp/commit/ea918c51fa50eef641f8191f828abb9e72aeb0eb))
* restore headless entitlement on fresh desktop-only installs ([#320](https://github.com/william0wang/zcode-acp/issues/320)) ([3204197](https://github.com/william0wang/zcode-acp/commit/3204197716347d0599e6a59bb9fe22f446dbe8b2))
* resume deleted sessions honestly and reload store-recovered sessions before first use ([ddafa66](https://github.com/william0wang/zcode-acp/commit/ddafa6677a55fc126b4c3305f691c2ab8b3df643))
* resume initial usage, elicit toolCallId/skip, interaction timeout ([024ef0c](https://github.com/william0wang/zcode-acp/commit/024ef0cfb1bcaba3ef94a365c46b6ba1a12dbd34))
* retire every advertised session before an instance shutdown kill ([b831e81](https://github.com/william0wang/zcode-acp/commit/b831e81039c8b8385ad0a3aebc88ff84db4810cf))
* retry session/resume to absorb backend cold-start window ([#28](https://github.com/william0wang/zcode-acp/issues/28)) ([0dd3bfa](https://github.com/william0wang/zcode-acp/commit/0dd3bfae0d16e80c8c8de7924c8a83c53cb5ffa2))
* retry session/resume to absorb backend cold-start window ([#29](https://github.com/william0wang/zcode-acp/issues/29)) ([2533a1b](https://github.com/william0wang/zcode-acp/commit/2533a1ba3edc31cad71e3a4bd4105a3575436453))
* retry transient turn.failed and degrade gracefully instead of ([#33](https://github.com/william0wang/zcode-acp/issues/33)) ([930b69f](https://github.com/william0wang/zcode-acp/commit/930b69f92c315a64ee843741dd3aa963982c09de))
* route /goal through extensions.ts and sync /model UI after switch ([#36](https://github.com/william0wang/zcode-acp/issues/36)) ([c58f927](https://github.com/william0wang/zcode-acp/commit/c58f9277ed2440dc52815c4bcf48e92db2df7aad))
* route ExitPlanMode through request_permission instead of ([#31](https://github.com/william0wang/zcode-acp/issues/31)) ([2afe5df](https://github.com/william0wang/zcode-acp/commit/2afe5df4a2e95b1abe4417a6f403722e18c2a97a))
* route server→client requests by sessionId to prevent cross-session popup leaks ([#12](https://github.com/william0wang/zcode-acp/issues/12)) ([174614f](https://github.com/william0wang/zcode-acp/commit/174614f4d81a11ced9b909fd1d9e7815f861a100))
* route the spec-spelled session/set_mode request ([#46](https://github.com/william0wang/zcode-acp/issues/46)) ([15fda81](https://github.com/william0wang/zcode-acp/commit/15fda818ee571531a4481163893ace17615cf63a))
* run auto-compact detached from the turn so cancel/preempt cannot kill it ([01d222a](https://github.com/william0wang/zcode-acp/commit/01d222a61a43780d29bf4b3c678d28126ad49089))
* run the login-shell env probe non-interactively and union PATH ([#251](https://github.com/william0wang/zcode-acp/issues/251)) ([b2e3ba0](https://github.com/william0wang/zcode-acp/commit/b2e3ba0716188808e4ff9c389a5e8046f625c697))
* **sandbox:** batch allow-restarts into one window with cooldown asks and chained continuations ([#107](https://github.com/william0wang/zcode-acp/issues/107)) ([2570a12](https://github.com/william0wang/zcode-acp/commit/2570a12e1ffc1ef87f7e02f23afc8dbe58578304))
* **sandbox:** centralize profile dirs under ~/.zcode-acp/sandbox with pid-aware sweeping ([#152](https://github.com/william0wang/zcode-acp/issues/152)) ([6830c4d](https://github.com/william0wang/zcode-acp/commit/6830c4d930a697f9c76922ff08af32bfab498a48))
* scope the boot-resume handshake arm per connection and ack unarmed TUI triggers ([#259](https://github.com/william0wang/zcode-acp/issues/259)) ([83bd091](https://github.com/william0wang/zcode-acp/commit/83bd091c67e6af6ac3e89f58d9ffbf74e328c495))
* scope turn-internal history reads with the backend's native pagination ([#236](https://github.com/william0wang/zcode-acp/issues/236)) ([d475e31](https://github.com/william0wang/zcode-acp/commit/d475e3105df5be87dd19a24bbbd2b4a52211c727))
* self-heal sessions evicted from the backend (Session is not active -32004) ([#69](https://github.com/william0wang/zcode-acp/issues/69)) ([a801996](https://github.com/william0wang/zcode-acp/commit/a8019962ee02b66b6e4b658524007488bb238bca))
* send dynamic-workflow policy push mode under the upstream `mode` key ([18049d4](https://github.com/william0wang/zcode-acp/commit/18049d4f1304c5c9127d394a9abbafd4b64c561c))
* send only stdout delta in Bash terminal output to prevent replay ([#14](https://github.com/william0wang/zcode-acp/issues/14)) ([e0b4695](https://github.com/william0wang/zcode-acp/commit/e0b469509b816bbd3e580dc817b365a94d4a773a))
* send only stdout delta in Bash terminal output to prevent replay ([#15](https://github.com/william0wang/zcode-acp/issues/15)) ([2bb43cf](https://github.com/william0wang/zcode-acp/commit/2bb43cf8357044dc222501539d17dc7acc02b69b))
* settle big-session hydration without re-paying capped reads on every load ([b5f9773](https://github.com/william0wang/zcode-acp/commit/b5f97734f6855134afb344a57cea0af41ddc3829))
* settle hub dial failures once and prune corpse bridge registrations ([37a8107](https://github.com/william0wang/zcode-acp/commit/37a8107095a115cef3c6228fc460ff0b26622449))
* show Ollama Cloud dock percent at one-decimal precision and drop the constant window label ([95f01c9](https://github.com/william0wang/zcode-acp/commit/95f01c935d149b4d5c4a67e61094a3264eef1a6a))
* single-flight session resume with hydration settle to stop partial first-entry replay ([aeff59e](https://github.com/william0wang/zcode-acp/commit/aeff59e028710dacce1bcb0986507b79eda6d5b5))
* skip goal-loop turns when cancelling siblings during backend recovery ([5acd76d](https://github.com/william0wang/zcode-acp/commit/5acd76d17bae08812ea0c0661015c63b72c2dcfc))
* skip hidden tool-result user messages when computing replay turn starts ([8c77ef2](https://github.com/william0wang/zcode-acp/commit/8c77ef2e1d89c79f97afa45b9bc6038c83184991))
* skip keyless builtin providers and keep self-consistent env base URL overrides ([#183](https://github.com/william0wang/zcode-acp/issues/183)) ([d510d37](https://github.com/william0wang/zcode-acp/commit/d510d37025976a200a127fa00cd44180f66457a6))
* skip the hydration settle for metadata-only attaches ([#305](https://github.com/william0wang/zcode-acp/issues/305)) ([#305](https://github.com/william0wang/zcode-acp/issues/305)) ([f745d48](https://github.com/william0wang/zcode-acp/commit/f745d48635db9f5b8316b01c5b5643045c4d80d6))
* stabilize session/create flow — runtime-prefs handshake, third-party providers, lazy sessions, model state ([#38](https://github.com/william0wang/zcode-acp/issues/38)) ([17e9fc6](https://github.com/william0wang/zcode-acp/commit/17e9fc6a993c5575d46edc0efb116cc4fcd4ae81))
* stop dropping dragged-file attachments in session/prompt ([#24](https://github.com/william0wang/zcode-acp/issues/24)) ([53d85a1](https://github.com/william0wang/zcode-acp/commit/53d85a11c8d863a8e658aa2cadbf513bcf11d3d0))
* stop injecting the provider model endpoint as the app-server service origin ([#215](https://github.com/william0wang/zcode-acp/issues/215)) ([f7f97aa](https://github.com/william0wang/zcode-acp/commit/f7f97aa4f7aaa9410c052ad6bac4ebe23287db13))
* stop pushing output to UI after session/cancel ([#37](https://github.com/william0wang/zcode-acp/issues/37)) ([d140db6](https://github.com/william0wang/zcode-acp/commit/d140db6bf8b3293f721519ba2840e5aac15d3a91))
* stop re-advertising remotely closed sessions when their dying turn or a late title lands ([5a85c42](https://github.com/william0wang/zcode-acp/commit/5a85c423d60aaa4594813b7d59303b3cf4bedcb2))
* stop writing the sandbox discovery template into unarmed workspaces ([#332](https://github.com/william0wang/zcode-acp/issues/332)) ([888385a](https://github.com/william0wang/zcode-acp/commit/888385ac5c0676e3985bd1c01c5a8f08e847b545))
* stop/cancel/preempt robustness aligned with Python reference + docs ([#3](https://github.com/william0wang/zcode-acp/issues/3)) ([3cec5e1](https://github.com/william0wang/zcode-acp/commit/3cec5e194425eff6cb54e6cd0097f762d752cd26))
* strip tagless reminders and dedupe replay history (0.3.2) ([#52](https://github.com/william0wang/zcode-acp/issues/52)) ([8242518](https://github.com/william0wang/zcode-acp/commit/8242518e06140ba11f0aec152761d1d1d7c3de21))
* supervise hub proxy keepalive pongs so dead phone links are terminated ([4c8436c](https://github.com/william0wang/zcode-acp/commit/4c8436c594ea108649b96adc54ee8d0aee3ef329))
* surface orphaned background asks with forward, auto-allow or push ([405ac49](https://github.com/william0wang/zcode-acp/commit/405ac491d364172dfb3e03e115e75ef9c82cb6c9))
* survive unhandled rejections and diary all warnings to disk ([#246](https://github.com/william0wang/zcode-acp/issues/246)) ([82b5122](https://github.com/william0wang/zcode-acp/commit/82b51222510a94af302f44a3651c2002aa32aef1))
* sync meta_json.title in updateSessionTitle so ZCode App shows it ([#16](https://github.com/william0wang/zcode-acp/issues/16)) ([04e7ac5](https://github.com/william0wang/zcode-acp/commit/04e7ac5af9e297757faf9391b4bef3573336525d))
* sync tasks-index format and 3.3.0 protocol for ZCode App session ([#11](https://github.com/william0wang/zcode-acp/issues/11)) ([7f7fc38](https://github.com/william0wang/zcode-acp/commit/7f7fc38570c656c1418343607f53e0ac07451b12))
* tell attached clients when a raced interaction ask was decided ([f5d5e5a](https://github.com/william0wang/zcode-acp/commit/f5d5e5ad625bef95284a075c8dc58d8c246bf884))
* **tests:** strip the serve-bridge birth env in the hermetic setup ([f184e29](https://github.com/william0wang/zcode-acp/commit/f184e299e0d811d61a8a9b66017b72bd7bf6ac24))
* tombstone every session-id spelling of a remotely closed conversation ([8c09883](https://github.com/william0wang/zcode-acp/commit/8c098832322f4276c69528d35744e980c9e55f22))
* treat personal model list as authoritative for custom providers ([66168dd](https://github.com/william0wang/zcode-acp/commit/66168ddcbc7885e766638c5842ba076c5f8ce8a5))
* **tui:** keep quota dock resident during turns and show reset as a clock time ([#141](https://github.com/william0wang/zcode-acp/issues/141)) ([df79531](https://github.com/william0wang/zcode-acp/commit/df795313fe9d4de167273bfa7fc7e0699534bd63))
* **tui:** pin zcode-acp-martty so the approval popup shows the full request ([bd72cd9](https://github.com/william0wang/zcode-acp/commit/bd72cd9debe36df490b9e5b4d50d868d1db2e841))
* upgrade npm in release publish job for trusted publishing ([#95](https://github.com/william0wang/zcode-acp/issues/95)) ([2e9b343](https://github.com/william0wang/zcode-acp/commit/2e9b343071c5ea8e4035168af20100c3ea9ebf08))
* use the antigravity hub User-Agent so quota reads include the Gemini family ([ad6c175](https://github.com/william0wang/zcode-acp/commit/ad6c175d7014bf1c20053e5736d898034b4df034))
* wait indefinitely for user confirmation instead of auto-declining ([#35](https://github.com/william0wang/zcode-acp/issues/35)) ([5c0f894](https://github.com/william0wang/zcode-acp/commit/5c0f89472e935e96f3e2a6a61f1d049c7fab7ef5))

## [0.79.2](https://github.com/william0wang/zcode-acp/compare/v0.79.1...v0.79.2) (2026-10-29)


### Bug Fixes

* replay tool cards under the store's real callId so live updates can patch them ([f213c15](https://github.com/william0wang/zcode-acp/commit/f213c150c8c253d3e82ab376ff5f58edbae1c75c))

## [0.79.1](https://github.com/william0wang/zcode-acp/compare/v0.79.0...v0.79.1) (2026-10-29)


### Bug Fixes

* retire every advertised session before an instance shutdown kill ([b831e81](https://github.com/william0wang/zcode-acp/commit/b831e81039c8b8385ad0a3aebc88ff84db4810cf))

## [0.79.0](https://github.com/william0wang/zcode-acp/compare/v0.78.0...v0.79.0) (2026-10-28)


### Features

* bounded resend for one-shot gateway failures + graceful exhaustion degrade ([8a63196](https://github.com/william0wang/zcode-acp/commit/8a63196ea3f982871b3dfd312164bc33d25a9806))


### Bug Fixes

* persist remote-close retirement so a respawned serve bridge cannot resurrect a closed session ([19530c2](https://github.com/william0wang/zcode-acp/commit/19530c2a61d30c8bea225e84f284acb2fa8da94c))

## [0.78.0](https://github.com/william0wang/zcode-acp/compare/v0.77.0...v0.78.0) (2026-10-28)


### Features

* hub close tombstone with auto/user resume intent and orderly serve self-exit ([83f9903](https://github.com/william0wang/zcode-acp/commit/83f9903ea123d0e918cb9cc84352753a77d67516))


### Bug Fixes

* implement authenticate and read manual coding-plan keys from provider_config ([#344](https://github.com/william0wang/zcode-acp/issues/344)) ([4a88f58](https://github.com/william0wang/zcode-acp/commit/4a88f58985251587081305fdd08d04530eee7171))
* keep an auto session/load from resurrecting a remotely closed session ([7e8ab77](https://github.com/william0wang/zcode-acp/commit/7e8ab7748ffa19192cce242d1e570c5191a90cac))
* replay prose-less tool messages id-less so adjacent calls coalesce after resume ([c445979](https://github.com/william0wang/zcode-acp/commit/c445979bb90694f8a669ff30a9e5fb50ecfa2d83))
* tombstone every session-id spelling of a remotely closed conversation ([8c09883](https://github.com/william0wang/zcode-acp/commit/8c098832322f4276c69528d35744e980c9e55f22))

## [0.77.0](https://github.com/william0wang/zcode-acp/compare/v0.76.3...v0.77.0) (2026-10-28)


### Features

* add private terminal coding plan account setup ([#316](https://github.com/william0wang/zcode-acp/issues/316)) ([166b9ac](https://github.com/william0wang/zcode-acp/commit/166b9ac62712411b07c06e0277ef0786cc92b858))


### Bug Fixes

* name the bridge plan's model in App task rows ([#343](https://github.com/william0wang/zcode-acp/issues/343)) ([0a0913d](https://github.com/william0wang/zcode-acp/commit/0a0913d847b63dd9d9753694b454c9b1f80d3738))

## [0.76.3](https://github.com/william0wang/zcode-acp/compare/v0.76.2...v0.76.3) (2026-10-26)


### Bug Fixes

* carry ZCODE_DISALLOWED_TOOLS as toolDenylist on session create/resume ([#340](https://github.com/william0wang/zcode-acp/issues/340)) ([e4462f1](https://github.com/william0wang/zcode-acp/commit/e4462f165f65d6711831b9c91e6f1e1a90c8c758))
* stop re-advertising remotely closed sessions when their dying turn or a late title lands ([5a85c42](https://github.com/william0wang/zcode-acp/commit/5a85c423d60aaa4594813b7d59303b3cf4bedcb2))

## [0.76.2](https://github.com/william0wang/zcode-acp/compare/v0.76.1...v0.76.2) (2026-10-21)


### Bug Fixes

* keep the hub heartbeat off the discovery refresh and name instances in rejection logs ([6e26ace](https://github.com/william0wang/zcode-acp/commit/6e26acea6f3289fbfb43ba9db485a9c72b413de6))

## [0.76.1](https://github.com/william0wang/zcode-acp/compare/v0.76.0...v0.76.1) (2026-10-21)


### Bug Fixes

* broadcast turn lifecycle state so attach-only clients clear running and flush queued prompts ([ceb6d7f](https://github.com/william0wang/zcode-acp/commit/ceb6d7f378044d474b30d6f0022045137af8634b))

## [0.76.0](https://github.com/william0wang/zcode-acp/compare/v0.75.0...v0.76.0) (2026-10-21)


### Features

* edit provider endpoints, probe model connectivity and expose agent advanced fields from the settings API ([753c824](https://github.com/william0wang/zcode-acp/commit/753c82471f1282aa46705e73c90ccaf56d2b7b15))
* hub Desktop Presence — recent-request presence tier and live-bridge reuse (ADR-0033 amendment) ([ee659f4](https://github.com/william0wang/zcode-acp/commit/ee659f4d7ec55f1477f4059ec1a999a6445429b8))


### Bug Fixes

* **tests:** strip the serve-bridge birth env in the hermetic setup ([f184e29](https://github.com/william0wang/zcode-acp/commit/f184e299e0d811d61a8a9b66017b72bd7bf6ac24))

## [0.75.0](https://github.com/william0wang/zcode-acp/compare/v0.74.0...v0.75.0) (2026-10-20)


### Features

* header-based desktop presence, headless resume, messageId on replayed cards, force close stops running turns ([cfcbc5d](https://github.com/william0wang/zcode-acp/commit/cfcbc5db2200bad01bdf197f772b902926fade58))


### Bug Fixes

* settle hub dial failures once and prune corpse bridge registrations ([37a8107](https://github.com/william0wang/zcode-acp/commit/37a8107095a115cef3c6228fc460ff0b26622449))
* use the antigravity hub User-Agent so quota reads include the Gemini family ([ad6c175](https://github.com/william0wang/zcode-acp/commit/ad6c175d7014bf1c20053e5736d898034b4df034))

## [0.74.0](https://github.com/william0wang/zcode-acp/compare/v0.73.0...v0.74.0) (2026-10-19)


### Features

* add API-key fallback source for Opencode Go usage (cookie stays preferred) ([5f57c34](https://github.com/william0wang/zcode-acp/commit/5f57c343b4fc072df09ad38e9aa25686d6a3f6d3))

## [0.73.0](https://github.com/william0wang/zcode-acp/compare/v0.72.0...v0.73.0) (2026-10-19)


### Features

* hub Desktop Presence — a connected desktop client incubates new sessions headless (ADR-0016 amendment) ([5a310bd](https://github.com/william0wang/zcode-acp/commit/5a310bd7b3d4ab6b8c2b4b27432e63625a4ac86a))


### Bug Fixes

* stop writing the sandbox discovery template into unarmed workspaces ([#332](https://github.com/william0wang/zcode-acp/issues/332)) ([888385a](https://github.com/william0wang/zcode-acp/commit/888385ac5c0676e3985bd1c01c5a8f08e847b545))

## [0.72.0](https://github.com/william0wang/zcode-acp/compare/v0.71.0...v0.72.0) (2026-10-15)


### Features

* carry turn usage and wall time on the turnState end notification ([bfa3a25](https://github.com/william0wang/zcode-acp/commit/bfa3a25ed0ed96d087de758d54891f21408c9dec))

## [0.71.0](https://github.com/william0wang/zcode-acp/compare/v0.70.0...v0.71.0) (2026-10-15)


### Features

* show CLIProxy quota as pool-wide 5h/week aggregates ([e0a06b9](https://github.com/william0wang/zcode-acp/commit/e0a06b99c25eb943f974a31e31ce160e3fef9835))

## [0.70.0](https://github.com/william0wang/zcode-acp/compare/v0.69.4...v0.70.0) (2026-10-15)


### Features

* add the CLIProxyAPI quota card and converge quota reads on the hub cache ([8f232e3](https://github.com/william0wang/zcode-acp/commit/8f232e30279d1a16f8a25dcf299221ee4222f4fd))


### Bug Fixes

* make the cliproxy quota card work against real antigravity accounts ([32f3014](https://github.com/william0wang/zcode-acp/commit/32f3014ca0ecdad1d7743bc12bc7368e34ba42d9))

## [0.69.4](https://github.com/william0wang/zcode-acp/compare/v0.69.3...v0.69.4) (2026-10-14)


### Bug Fixes

* dedupe quota threshold pushes across hub and bridge processes ([0a624b2](https://github.com/william0wang/zcode-acp/commit/0a624b297808085167b5d27a7e3513cbd74d490e))
* ollama monthly percent uses billing-period spend, not rolling 30d ([7f8725a](https://github.com/william0wang/zcode-acp/commit/7f8725a1d092420a7a21c0b3adba832ecc3ac648))

## [0.69.3](https://github.com/william0wang/zcode-acp/compare/v0.69.2...v0.69.3) (2026-10-13)


### Bug Fixes

* advertise the configured initial mode for pending sessions ([84b9687](https://github.com/william0wang/zcode-acp/commit/84b96871672087d52f1791d774ec016db874840a))
* make the sandbox allow loop own turn pacing (freeze, hold, unattended timeout) ([71c6e6d](https://github.com/william0wang/zcode-acp/commit/71c6e6d0bd8474e22fd78c39480f5fe3ac6044af))

## [0.69.2](https://github.com/william0wang/zcode-acp/compare/v0.69.1...v0.69.2) (2026-10-12)


### Bug Fixes

* send dynamic-workflow policy push mode under the upstream `mode` key ([18049d4](https://github.com/william0wang/zcode-acp/commit/18049d4f1304c5c9127d394a9abbafd4b64c561c))

## [0.69.1](https://github.com/william0wang/zcode-acp/compare/v0.69.0...v0.69.1) (2026-10-12)


### Bug Fixes

* gate the guarded create-fallback on the mode actually sent ([bf730c3](https://github.com/william0wang/zcode-acp/commit/bf730c3ed897bc628b960eaa3b3518758fba4343))

## [0.69.0](https://github.com/william0wang/zcode-acp/compare/v0.68.2...v0.69.0) (2026-10-12)


### Features

* adapt to ZCode 3.15.1 (guarded mode, dynamicWorkflowMode pass-through) ([364bfb4](https://github.com/william0wang/zcode-acp/commit/364bfb436a357fcc011096e3012073ac9955e139))

## [0.68.2](https://github.com/william0wang/zcode-acp/compare/v0.68.1...v0.68.2) (2026-10-12)


### Bug Fixes

* **dispatch:** keep the turn success status line off editor clients by default ([#319](https://github.com/william0wang/zcode-acp/issues/319)) ([ce1410e](https://github.com/william0wang/zcode-acp/commit/ce1410e129a1b92f5ef12e8db9f0eefdda5f7642))

## [0.68.1](https://github.com/william0wang/zcode-acp/compare/v0.68.0...v0.68.1) (2026-10-12)


### Bug Fixes

* restore headless entitlement on fresh desktop-only installs ([#320](https://github.com/william0wang/zcode-acp/issues/320)) ([3204197](https://github.com/william0wang/zcode-acp/commit/3204197716347d0599e6a59bb9fe22f446dbe8b2))

## [0.68.0](https://github.com/william0wang/zcode-acp/compare/v0.67.0...v0.68.0) (2026-10-12)


### Features

* bundle zcode-acp-martty 0.3.1-zcode.1 (upstream 0.3.1 sync) ([f8651f2](https://github.com/william0wang/zcode-acp/commit/f8651f27a3ea822197bc54443935339d2b82446e))

## [0.67.0](https://github.com/william0wang/zcode-acp/compare/v0.66.0...v0.67.0) (2026-10-10)


### Features

* allow opting out of successful completion status messages ([#313](https://github.com/william0wang/zcode-acp/issues/313)) ([690172a](https://github.com/william0wang/zcode-acp/commit/690172a6e3ecb816a0e562967c2da9e0d321f5a2))
* preserve embedded prompt resources and attachment bytes ([#315](https://github.com/william0wang/zcode-acp/issues/315)) ([44e0c23](https://github.com/william0wang/zcode-acp/commit/44e0c236a3ebff2c129d005692a14839b3f5995c))


### Bug Fixes

* preserve provider bootstrap paths without a personal table ([#314](https://github.com/william0wang/zcode-acp/issues/314)) ([89e54da](https://github.com/william0wang/zcode-acp/commit/89e54dad051da537622e11597b8b9c5505a8c82a))

## [0.66.0](https://github.com/william0wang/zcode-acp/compare/v0.65.1...v0.66.0) (2026-10-10)


### Features

* derive Ollama Cloud quota from the 2026-10 spend analytics API ([730a0bc](https://github.com/william0wang/zcode-acp/commit/730a0bc3e74ac9dbf90231bf074adabefd3025f4))


### Bug Fixes

* dual-emit turnState under the ACP-reserved _zcode name ([#311](https://github.com/william0wang/zcode-acp/issues/311)) ([9b86e51](https://github.com/william0wang/zcode-acp/commit/9b86e513dd35d4f2a54ea9023b157edd59988948))

## [0.65.1](https://github.com/william0wang/zcode-acp/compare/v0.65.0...v0.65.1) (2026-10-06)


### Bug Fixes

* allowlist the hub relaunch plist env and write it 0600 ([#309](https://github.com/william0wang/zcode-acp/issues/309)) ([2a7f2b4](https://github.com/william0wang/zcode-acp/commit/2a7f2b4ed2b1deaccc4940ff96e13b5844fcd2c4))

## [0.65.0](https://github.com/william0wang/zcode-acp/compare/v0.64.1...v0.65.0) (2026-10-06)


### Features

* add remote.projectRoots widening and GET /api/fs/list for browse-and-create ([#307](https://github.com/william0wang/zcode-acp/issues/307)) ([066bb36](https://github.com/william0wang/zcode-acp/commit/066bb36954296df976531e5ce051e909a6f86cba))

## [0.64.1](https://github.com/william0wang/zcode-acp/compare/v0.64.0...v0.64.1) (2026-10-06)


### Bug Fixes

* skip the hydration settle for metadata-only attaches ([#305](https://github.com/william0wang/zcode-acp/issues/305)) ([#305](https://github.com/william0wang/zcode-acp/issues/305)) ([f745d48](https://github.com/william0wang/zcode-acp/commit/f745d48635db9f5b8316b01c5b5643045c4d80d6))

## [0.64.0](https://github.com/william0wang/zcode-acp/compare/v0.63.1...v0.64.0) (2026-10-06)


### Features

* add lastMessageId to replayMeta for client-side reconciliation ([#303](https://github.com/william0wang/zcode-acp/issues/303)) ([3e7a576](https://github.com/william0wang/zcode-acp/commit/3e7a5761d5163339df8c18d963c7e5d50886b74a))

## [0.63.1](https://github.com/william0wang/zcode-acp/compare/v0.63.0...v0.63.1) (2026-10-06)


### Bug Fixes

* guard replay reads against mid-hydration prefixes across backend respawns ([#301](https://github.com/william0wang/zcode-acp/issues/301)) ([a09fd43](https://github.com/william0wang/zcode-acp/commit/a09fd4387dfd622f510de7214f85cdfc967d6422))

## [0.63.0](https://github.com/william0wang/zcode-acp/compare/v0.62.0...v0.63.0) (2026-10-05)


### Features

* serve recently finished runs from the workflow overview ([3d5e226](https://github.com/william0wang/zcode-acp/commit/3d5e226d74a6723d8ed2561c505ad69099856a37))

## [0.62.0](https://github.com/william0wang/zcode-acp/compare/v0.61.0...v0.62.0) (2026-10-04)


### Features

* serve machine system stats from the hub (/api/system-stats) ([f7e610d](https://github.com/william0wang/zcode-acp/commit/f7e610d9ccba7b95fc2ecb7ef8b2cacaca148789))

## [0.61.0](https://github.com/william0wang/zcode-acp/compare/v0.60.0...v0.61.0) (2026-10-02)


### Features

* wait out quota exhaustion and continue automatically ([#297](https://github.com/william0wang/zcode-acp/issues/297)) ([6b18ebf](https://github.com/william0wang/zcode-acp/commit/6b18ebfeede58eba7d572da89e5428af1d126c78))

## [0.60.0](https://github.com/william0wang/zcode-acp/compare/v0.59.0...v0.60.0) (2026-10-01)


### Features

* add 60%, 95% and 98% quota push tiers ([967d8b7](https://github.com/william0wang/zcode-acp/commit/967d8b73dd1eaffdee9694defbeacd2ed673f68c))
* serve machine-level workflow overview from the hub ([36c44a4](https://github.com/william0wang/zcode-acp/commit/36c44a4816aa24399a0e9c904cdc0f90320e0894))

## [0.59.0](https://github.com/william0wang/zcode-acp/compare/v0.58.1...v0.59.0) (2026-10-01)


### Features

* push quota threshold warnings over WeCom ([9a68bd9](https://github.com/william0wang/zcode-acp/commit/9a68bd927b9e64d9f2adb3bce38eda8c44bd6803))
* push workflow stage digests over WeCom ([9367454](https://github.com/william0wang/zcode-acp/commit/9367454592bdf19f4e3bfcd2707cc0280b8c0613)), closes [#294](https://github.com/william0wang/zcode-acp/issues/294)

## [0.58.1](https://github.com/william0wang/zcode-acp/compare/v0.58.0...v0.58.1) (2026-10-01)


### Bug Fixes

* hold sandbox allow asks through the interaction funnel instead of a 120s timeout ([ff4567d](https://github.com/william0wang/zcode-acp/commit/ff4567d7b957561308ee73ef532ed7d3aa561b8f))

## [0.58.0](https://github.com/william0wang/zcode-acp/compare/v0.57.0...v0.58.0) (2026-10-01)


### Features

* bridge-side workflow run dismissal with hide-list filtering ([11af5f3](https://github.com/william0wang/zcode-acp/commit/11af5f35cd8590607365e28c194a7f8ee554d1f5))


### Bug Fixes

* surface orphaned background asks with forward, auto-allow or push ([405ac49](https://github.com/william0wang/zcode-acp/commit/405ac491d364172dfb3e03e115e75ef9c82cb6c9))

## [0.57.0](https://github.com/william0wang/zcode-acp/compare/v0.56.0...v0.57.0) (2026-10-01)


### Features

* run-session aliases on journal rows, session workflowActivity and list-change broadcast ([ca67c92](https://github.com/william0wang/zcode-acp/commit/ca67c924007310ba934b31746a575212f13fce0a))

## [0.56.0](https://github.com/william0wang/zcode-acp/compare/v0.55.0...v0.56.0) (2026-10-01)


### Features

* session-scoped always-allow for workflow approvals, run stop route and faster permission push watchdog ([f1fe33a](https://github.com/william0wang/zcode-acp/commit/f1fe33ad3f8296020de52af50dd9e2327fe971be))

## [0.55.0](https://github.com/william0wang/zcode-acp/compare/v0.54.0...v0.55.0) (2026-09-30)


### Features

* add platform usage stats endpoint for the mobile app usage page ([#288](https://github.com/william0wang/zcode-acp/issues/288)) ([75d5208](https://github.com/william0wang/zcode-acp/commit/75d5208262b7e152e7516c68c144eb8db2d6be14))

## [0.54.0](https://github.com/william0wang/zcode-acp/compare/v0.53.3...v0.54.0) (2026-09-30)


### Features

* revive soft-deleted projects when reopened from CLI or editor ([#285](https://github.com/william0wang/zcode-acp/issues/285)) ([8f44790](https://github.com/william0wang/zcode-acp/commit/8f4479080c0f1cda516d1c66b6f37134a1196973))

## [0.53.3](https://github.com/william0wang/zcode-acp/compare/v0.53.2...v0.53.3) (2026-09-30)


### Bug Fixes

* make Ghostty TUI tabs auto-close on exit and start in the project directory ([#283](https://github.com/william0wang/zcode-acp/issues/283)) ([821c401](https://github.com/william0wang/zcode-acp/commit/821c4019de670c750765f0eb1a91c9e4e3439016))

## [0.53.2](https://github.com/william0wang/zcode-acp/compare/v0.53.1...v0.53.2) (2026-09-30)


### Bug Fixes

* hide archived-only projects, label interaction pushes, follow plan mode ([#281](https://github.com/william0wang/zcode-acp/issues/281)) ([9f66a24](https://github.com/william0wang/zcode-acp/commit/9f66a24c6151999768a1a23a727641e420f61509))

## [0.53.1](https://github.com/william0wang/zcode-acp/compare/v0.53.0...v0.53.1) (2026-09-30)


### Bug Fixes

* refuse workflow routes under an explicit disabled gate override ([#279](https://github.com/william0wang/zcode-acp/issues/279)) ([92cd6f3](https://github.com/william0wang/zcode-acp/commit/92cd6f314ddf19136a97373138832544c203d549))

## [0.53.0](https://github.com/william0wang/zcode-acp/compare/v0.52.0...v0.53.0) (2026-09-30)


### Features

* workflow-gate switch, unanswered-ask push, and project/session soft delete ([#277](https://github.com/william0wang/zcode-acp/issues/277)) ([3f542de](https://github.com/william0wang/zcode-acp/commit/3f542de28f1ddd8a4093dc5bb3c47815144607ad))

## [0.52.0](https://github.com/william0wang/zcode-acp/compare/v0.51.1...v0.52.0) (2026-09-29)


### Features

* add auto-compact push and a 30s user-presence quiet window ([#275](https://github.com/william0wang/zcode-acp/issues/275)) ([5a9c457](https://github.com/william0wang/zcode-acp/commit/5a9c45769b3273ec43abe245c9164e28cbd0536c))

## [0.51.1](https://github.com/william0wang/zcode-acp/compare/v0.51.0...v0.51.1) (2026-09-29)


### Bug Fixes

* normalize account/builtin provider spellings in the resume model repair ([#270](https://github.com/william0wang/zcode-acp/issues/270)) ([e6ea04f](https://github.com/william0wang/zcode-acp/commit/e6ea04fe526a8ff4b4c998e8d2308a9771e213e8))

## [0.51.0](https://github.com/william0wang/zcode-acp/compare/v0.50.0...v0.51.0) (2026-09-29)


### Features

* expand a leading ~ in remote.webDir to the home dir ([139ea9b](https://github.com/william0wang/zcode-acp/commit/139ea9bb26dfad5f203679a4afb950ee77bece45))
* route WeCom push through an optional static-IP relay ([3ca2e77](https://github.com/william0wang/zcode-acp/commit/3ca2e773d7738f9e0488805672a4bf249e321f6d))

## [0.50.0](https://github.com/william0wang/zcode-acp/compare/v0.49.2...v0.50.0) (2026-09-28)


### Features

* serve the web client same-origin from the hub via remote.webDir ([9fb2e01](https://github.com/william0wang/zcode-acp/commit/9fb2e016264c04ed9683d367fdaacec1ba74689a))

## [0.49.2](https://github.com/william0wang/zcode-acp/compare/v0.49.1...v0.49.2) (2026-09-28)


### Bug Fixes

* effort picker shows the switched model's levels (zcode-acp-martty 0.2.39-zcode.6) ([bff817e](https://github.com/william0wang/zcode-acp/commit/bff817e4fd392b17c429304e04a334269857b998))

## [0.49.1](https://github.com/william0wang/zcode-acp/compare/v0.49.0...v0.49.1) (2026-09-28)


### Bug Fixes

* recover model switches from stale reasoning-level sources with a level ladder ([c8ec1ec](https://github.com/william0wang/zcode-acp/commit/c8ec1ec597ed19883380903981e7ea4ad0763e56))

## [0.49.0](https://github.com/william0wang/zcode-acp/compare/v0.48.1...v0.49.0) (2026-09-28)


### Features

* add workflow run settings amendment route for app parity ([#265](https://github.com/william0wang/zcode-acp/issues/265)) ([627c76c](https://github.com/william0wang/zcode-acp/commit/627c76c17dda0df671d0e500242c0e3df2a0893f))

## [0.48.1](https://github.com/william0wang/zcode-acp/compare/v0.48.0...v0.48.1) (2026-09-28)


### Bug Fixes

* treat personal model list as authoritative for custom providers ([66168dd](https://github.com/william0wang/zcode-acp/commit/66168ddcbc7885e766638c5842ba076c5f8ce8a5))

## [0.48.0](https://github.com/william0wang/zcode-acp/compare/v0.47.10...v0.48.0) (2026-09-25)


### Features

* full dynamic-workflow support with desktop-host-aligned remote gate ([#261](https://github.com/william0wang/zcode-acp/issues/261)) ([6412d0d](https://github.com/william0wang/zcode-acp/commit/6412d0d545bfe81e2d7f582729f8587a383cccd0))

## [0.47.10](https://github.com/william0wang/zcode-acp/compare/v0.47.9...v0.47.10) (2026-09-23)


### Bug Fixes

* scope the boot-resume handshake arm per connection and ack unarmed TUI triggers ([#259](https://github.com/william0wang/zcode-acp/issues/259)) ([83bd091](https://github.com/william0wang/zcode-acp/commit/83bd091c67e6af6ac3e89f58d9ffbf74e328c495))

## [0.47.9](https://github.com/william0wang/zcode-acp/compare/v0.47.8...v0.47.9) (2026-09-23)


### Bug Fixes

* report context occupancy only in usage_update, never cumulative tokens ([#257](https://github.com/william0wang/zcode-acp/issues/257)) ([11c3688](https://github.com/william0wang/zcode-acp/commit/11c36885608a556fa8daa939e445f1a94eb24296)), closes [#228](https://github.com/william0wang/zcode-acp/issues/228)

## [0.47.8](https://github.com/william0wang/zcode-acp/compare/v0.47.7...v0.47.8) (2026-09-23)


### Bug Fixes

* report the manual /compact window as busy so prompts queue instead of erroring ([#255](https://github.com/william0wang/zcode-acp/issues/255)) ([58fbbe5](https://github.com/william0wang/zcode-acp/commit/58fbbe548349b2cc2ebc0bd4e0826662a9b541a6))

## [0.47.7](https://github.com/william0wang/zcode-acp/compare/v0.47.6...v0.47.7) (2026-09-23)


### Bug Fixes

* harden the last two days of changes (review follow-ups) ([#253](https://github.com/william0wang/zcode-acp/issues/253)) ([05e8028](https://github.com/william0wang/zcode-acp/commit/05e802828a3d4c3f5d50676e2e20426bd8f25f69))

## [0.47.6](https://github.com/william0wang/zcode-acp/compare/v0.47.5...v0.47.6) (2026-09-23)


### Bug Fixes

* run the login-shell env probe non-interactively and union PATH ([#251](https://github.com/william0wang/zcode-acp/issues/251)) ([b2e3ba0](https://github.com/william0wang/zcode-acp/commit/b2e3ba0716188808e4ff9c389a5e8046f625c697))

## [0.47.5](https://github.com/william0wang/zcode-acp/compare/v0.47.4...v0.47.5) (2026-09-23)


### Bug Fixes

* emit turnState running:false on boot-resume trigger and early returns ([#249](https://github.com/william0wang/zcode-acp/issues/249)) ([a22d206](https://github.com/william0wang/zcode-acp/commit/a22d2064d77bca74261c2aae7520b9d3867ecd52))

## [0.47.4](https://github.com/william0wang/zcode-acp/compare/v0.47.3...v0.47.4) (2026-09-23)


### Bug Fixes

* report the auto-compact window as busy so held prompts stay visible ([#247](https://github.com/william0wang/zcode-acp/issues/247)) ([cb496f7](https://github.com/william0wang/zcode-acp/commit/cb496f790fb8af75936d5eed0f07626134871d2e))
* survive unhandled rejections and diary all warnings to disk ([#246](https://github.com/william0wang/zcode-acp/issues/246)) ([82b5122](https://github.com/william0wang/zcode-acp/commit/82b51222510a94af302f44a3651c2002aa32aef1))

## [0.47.3](https://github.com/william0wang/zcode-acp/compare/v0.47.2...v0.47.3) (2026-09-23)


### Bug Fixes

* hold prompts during auto-compact instead of rejecting them ([#244](https://github.com/william0wang/zcode-acp/issues/244)) ([c5cbac1](https://github.com/william0wang/zcode-acp/commit/c5cbac13942327e40af80bac8f2f1d665aa7291f))

## [0.47.2](https://github.com/william0wang/zcode-acp/compare/v0.47.1...v0.47.2) (2026-09-23)


### Bug Fixes

* give remotely-spawned processes the login shell's environment and the project cwd ([#242](https://github.com/william0wang/zcode-acp/issues/242)) ([2f645c4](https://github.com/william0wang/zcode-acp/commit/2f645c41ee4dc4821e98c114753ed6ae3dc03f05))

## [0.47.1](https://github.com/william0wang/zcode-acp/compare/v0.47.0...v0.47.1) (2026-09-23)


### Bug Fixes

* answer a refused settings write with 400 instead of the retry-forever 504 ([#240](https://github.com/william0wang/zcode-acp/issues/240)) ([774bdcc](https://github.com/william0wang/zcode-acp/commit/774bdcce5586fcf463aba32dc8dac15f66f39851))

## [0.47.0](https://github.com/william0wang/zcode-acp/compare/v0.46.7...v0.47.0) (2026-09-22)


### Features

* settings API for ZCode configuration management ([#238](https://github.com/william0wang/zcode-acp/issues/238)) ([3f6ef1b](https://github.com/william0wang/zcode-acp/commit/3f6ef1b0a9004dcedae1fa7718bc1506e18fa236))

## [0.46.7](https://github.com/william0wang/zcode-acp/compare/v0.46.6...v0.46.7) (2026-09-22)


### Bug Fixes

* scope turn-internal history reads with the backend's native pagination ([#236](https://github.com/william0wang/zcode-acp/issues/236)) ([d475e31](https://github.com/william0wang/zcode-acp/commit/d475e3105df5be87dd19a24bbbd2b4a52211c727))

## [0.46.6](https://github.com/william0wang/zcode-acp/compare/v0.46.5...v0.46.6) (2026-09-21)


### Bug Fixes

* align permission replies, turn terminals, model lists and backend layout with 0.16.9 ([#234](https://github.com/william0wang/zcode-acp/issues/234)) ([4f8b41f](https://github.com/william0wang/zcode-acp/commit/4f8b41f464054af73d41d922b42bbc60f5d31ec6))

## [0.46.5](https://github.com/william0wang/zcode-acp/compare/v0.46.4...v0.46.5) (2026-09-21)


### Bug Fixes

* read turnId from the event envelope so turn attribution works on 0.16.9 ([#232](https://github.com/william0wang/zcode-acp/issues/232)) ([d4dcc3f](https://github.com/william0wang/zcode-acp/commit/d4dcc3f9465d45204d8db616c8028023d97118b6))

## [0.46.4](https://github.com/william0wang/zcode-acp/compare/v0.46.3...v0.46.4) (2026-09-21)


### Bug Fixes

* remember slash model switches, target /resume replay, arbitrate choices across aliases ([#230](https://github.com/william0wang/zcode-acp/issues/230)) ([3fc37ab](https://github.com/william0wang/zcode-acp/commit/3fc37ab54eb6bb00015cd6954115ad7ad1a3de2e))

## [0.46.3](https://github.com/william0wang/zcode-acp/compare/v0.46.2...v0.46.3) (2026-09-21)


### Bug Fixes

* carry the TUI stats dock filter into hub-incubated windows ([#227](https://github.com/william0wang/zcode-acp/issues/227)) ([d10e521](https://github.com/william0wang/zcode-acp/commit/d10e5219a1719dcae71f7890ba04814ee60ab4e0))

## [0.46.2](https://github.com/william0wang/zcode-acp/compare/v0.46.1...v0.46.2) (2026-09-21)


### Bug Fixes

* replay targeting + model-choice hardening ([#225](https://github.com/william0wang/zcode-acp/issues/225)) ([f7628eb](https://github.com/william0wang/zcode-acp/commit/f7628eb77dfe1b73b851ecb560c8904251094cc5))

## [0.46.1](https://github.com/william0wang/zcode-acp/compare/v0.46.0...v0.46.1) (2026-09-21)


### Bug Fixes

* re-assert remembered model choice after resume to stop silent reverts ([#223](https://github.com/william0wang/zcode-acp/issues/223)) ([87f6189](https://github.com/william0wang/zcode-acp/commit/87f6189d2950364ba29a2e0f6344c959e565ae7f))

## [0.46.0](https://github.com/william0wang/zcode-acp/compare/v0.45.0...v0.46.0) (2026-09-21)


### Features

* drain-gate fast path, subagent status lines, turn stats, mcp health panel ([#221](https://github.com/william0wang/zcode-acp/issues/221)) ([6540ab7](https://github.com/william0wang/zcode-acp/commit/6540ab774788d7e3816b3478761e0b7bc5f5539c))

## [0.45.0](https://github.com/william0wang/zcode-acp/compare/v0.44.4...v0.45.0) (2026-09-21)


### Features

* align with the open-sourced ZCode backend (compact outcomes, /compact focus, 0.16.9 lock wording) ([#220](https://github.com/william0wang/zcode-acp/issues/220)) ([2527f53](https://github.com/william0wang/zcode-acp/commit/2527f536cc968afae66b2957a8d71f1c3641aa57))


### Bug Fixes

* stop injecting the provider model endpoint as the app-server service origin ([#215](https://github.com/william0wang/zcode-acp/issues/215)) ([f7f97aa](https://github.com/william0wang/zcode-acp/commit/f7f97aa4f7aaa9410c052ad6bac4ebe23287db13))

## [0.44.4](https://github.com/william0wang/zcode-acp/compare/v0.44.3...v0.44.4) (2026-09-20)


### Bug Fixes

* reject prompts during auto-compact instead of queuing behind the lock ([81fed9e](https://github.com/william0wang/zcode-acp/commit/81fed9e6473156781eafe6cbbeebacfa47bf9d5a))

## [0.44.3](https://github.com/william0wang/zcode-acp/compare/v0.44.2...v0.44.3) (2026-09-20)


### Bug Fixes

* bound turn-internal history reads and harden the settle watermark ([9f5a76c](https://github.com/william0wang/zcode-acp/commit/9f5a76cd394979d797503ef278bcdb005c902691))
* merge desktop provider_config.json models into the dropdown ([7a24f36](https://github.com/william0wang/zcode-acp/commit/7a24f3637d90b3d03c0cb2265c0499ae0b6da126))

## [0.44.2](https://github.com/william0wang/zcode-acp/compare/v0.44.1...v0.44.2) (2026-09-20)


### Bug Fixes

* settle big-session hydration without re-paying capped reads on every load ([b5f9773](https://github.com/william0wang/zcode-acp/commit/b5f97734f6855134afb344a57cea0af41ddc3829))

## [0.44.1](https://github.com/william0wang/zcode-acp/compare/v0.44.0...v0.44.1) (2026-09-19)


### Bug Fixes

* answer provider runtime headers at arrival so compact turns survive ([45a7f01](https://github.com/william0wang/zcode-acp/commit/45a7f014dbeed17817d7f80b69ddd534e74749ee))
* guard compaction turns from stops and scope the runtime-headers responder ([7ec703b](https://github.com/william0wang/zcode-acp/commit/7ec703b92b4afcbbda2715bc971190be2be34419))
* harden compaction stop guard and dead-reader settle from cross review ([34e9da1](https://github.com/william0wang/zcode-acp/commit/34e9da1f4ae0ced2a1b5f0cd8720406e5688b99d))
* re-settle hydration on capped resumes and mark load_earlier pages ([52914c3](https://github.com/william0wang/zcode-acp/commit/52914c3e03e8028a1f694cd152ed8e30a69bf8ee))
* run auto-compact detached from the turn so cancel/preempt cannot kill it ([01d222a](https://github.com/william0wang/zcode-acp/commit/01d222a61a43780d29bf4b3c678d28126ad49089))

## [0.44.0](https://github.com/william0wang/zcode-acp/compare/v0.43.4...v0.44.0) (2026-09-19)


### Features

* **config:** maintain all user preferences in the config file ([6bfb1b2](https://github.com/william0wang/zcode-acp/commit/6bfb1b24898e31f763eff8d8f5918e99f5d688d8))

## [0.43.4](https://github.com/william0wang/zcode-acp/compare/v0.43.3...v0.43.4) (2026-09-19)


### Bug Fixes

* attach dummy exit listeners before the shutdown kill to close a linux race ([5ae87ac](https://github.com/william0wang/zcode-acp/commit/5ae87ac3dc2e7c599c8357e5087e4bc381026ef0))
* **quota:** migrate opencode go to the console status API ([5b4966b](https://github.com/william0wang/zcode-acp/commit/5b4966bf9cc9b8844fb721c5ff5ad254834a6339))
* **remote:** tear the whole TUI tree down on instance shutdown ([f776da0](https://github.com/william0wang/zcode-acp/commit/f776da088c0b216bf392ee21e6ced7d799d2b785))

## [0.43.3](https://github.com/william0wang/zcode-acp/compare/v0.43.2...v0.43.3) (2026-09-18)


### Bug Fixes

* report cache-exclusive inputTokens in turn usage for correct cache hit rate ([056574a](https://github.com/william0wang/zcode-acp/commit/056574a86bcb725da77e218de9d130218f765596))
* resume deleted sessions honestly and reload store-recovered sessions before first use ([ddafa66](https://github.com/william0wang/zcode-acp/commit/ddafa6677a55fc126b4c3305f691c2ab8b3df643))

## [0.43.2](https://github.com/william0wang/zcode-acp/compare/v0.43.1...v0.43.2) (2026-09-18)


### Bug Fixes

* derive the account-to-config provider id mapping without the bundled table ([2b2fc7b](https://github.com/william0wang/zcode-acp/commit/2b2fc7b363478763d2d51f99c0dd13288ced6c5d))

## [0.43.1](https://github.com/william0wang/zcode-acp/compare/v0.43.0...v0.43.1) (2026-09-18)


### Bug Fixes

* prefer the configured model context window over the backend's placeholder in usage_update ([41d719a](https://github.com/william0wang/zcode-acp/commit/41d719aa41802f0db64458d16022aa3dabcaf9f9))

## [0.43.0](https://github.com/william0wang/zcode-acp/compare/v0.42.5...v0.43.0) (2026-09-18)


### Features

* adopt backend session titles and extend the busy window for background notification turns ([2cc671e](https://github.com/william0wang/zcode-acp/commit/2cc671e2c06111537e119bafd263605c0ea75167))

## [0.42.5](https://github.com/william0wang/zcode-acp/compare/v0.42.4...v0.42.5) (2026-09-17)


### Bug Fixes

* answer provider runtime headers with the coding-plan API key so GLM turns run ([ce3bdec](https://github.com/william0wang/zcode-acp/commit/ce3bdec14cd9f17090ca46a8ca00d235e2e144ce))

## [0.42.4](https://github.com/william0wang/zcode-acp/compare/v0.42.3...v0.42.4) (2026-09-17)


### Bug Fixes

* inject both provider-config env vars so the 3.12+ CLI uses the bundled table verbatim ([b0ecb89](https://github.com/william0wang/zcode-acp/commit/b0ecb8926860c1ee70a0f6f14aa1d2fc020f346f)), closes [#202](https://github.com/william0wang/zcode-acp/issues/202)

## [0.42.3](https://github.com/william0wang/zcode-acp/compare/v0.42.2...v0.42.3) (2026-09-17)


### Bug Fixes

* push the account provider snapshot and use the 3.12+ setModel shape so coding-plan models switch ([80ad523](https://github.com/william0wang/zcode-acp/commit/80ad523d42bea857bf920f9c4fe223b17f653b57))

## [0.42.2](https://github.com/william0wang/zcode-acp/compare/v0.42.1...v0.42.2) (2026-09-17)


### Bug Fixes

* inject ZCODE_BUILTIN_PROVIDER_CONFIG_FILE for bundled CLI launches ([8293b7c](https://github.com/william0wang/zcode-acp/commit/8293b7c4c3c8210e779a4f894018a8c5760010b6))
* require sustained probe failure before pruning a hub instance ([ea918c5](https://github.com/william0wang/zcode-acp/commit/ea918c51fa50eef641f8191f828abb9e72aeb0eb))

## [0.42.1](https://github.com/william0wang/zcode-acp/compare/v0.42.0...v0.42.1) (2026-09-17)


### Bug Fixes

* show Ollama Cloud dock percent at one-decimal precision and drop the constant window label ([95f01c9](https://github.com/william0wang/zcode-acp/commit/95f01c935d149b4d5c4a67e61094a3264eef1a6a))

## [0.42.0](https://github.com/william0wang/zcode-acp/compare/v0.41.0...v0.42.0) (2026-09-17)


### Features

* drop the TPS dock segment and show Ollama Cloud quota with derived reset times ([83e7bcb](https://github.com/william0wang/zcode-acp/commit/83e7bcbacec46556db57edb044dd8c99f2f9c34c))

## [0.41.0](https://github.com/william0wang/zcode-acp/compare/v0.40.1...v0.41.0) (2026-09-16)


### Features

* add Ollama Cloud quota card with dual-plan support and unified quota credentials in user config ([2c9a076](https://github.com/william0wang/zcode-acp/commit/2c9a076e490fab97902f977f9a7a6428ad6e7f67))

## [0.40.1](https://github.com/william0wang/zcode-acp/compare/v0.40.0...v0.40.1) (2026-09-16)


### Bug Fixes

* disallow unservable Cron tools by default and record in-flight background tasks on shutdown ([#192](https://github.com/william0wang/zcode-acp/issues/192), [#194](https://github.com/william0wang/zcode-acp/issues/194)) ([444d13f](https://github.com/william0wang/zcode-acp/commit/444d13ff1b4c0bbbe9f1c5627327c67115e69ac5))
* re-send client mcpServers on every backend session load ([#193](https://github.com/william0wang/zcode-acp/issues/193)) ([90ccc13](https://github.com/william0wang/zcode-acp/commit/90ccc138f89400cfdae86c10eb710d0e7c0c2156))
* skip keyless builtin providers and keep self-consistent env base URL overrides ([#183](https://github.com/william0wang/zcode-acp/issues/183)) ([d510d37](https://github.com/william0wang/zcode-acp/commit/d510d37025976a200a127fa00cd44180f66457a6))

## [0.40.0](https://github.com/william0wang/zcode-acp/compare/v0.39.0...v0.40.0) (2026-09-16)


### Features

* notify serve-origin clients on remote session close ([387a2c4](https://github.com/william0wang/zcode-acp/commit/387a2c4da30fe334bc503148c435b62ab9f68b70))


### Bug Fixes

* broadcast extension settings switches to every attached client ([e005045](https://github.com/william0wang/zcode-acp/commit/e0050450f904b9155bf26c97870062a961c5ddfd))
* tell attached clients when a raced interaction ask was decided ([f5d5e5a](https://github.com/william0wang/zcode-acp/commit/f5d5e5ad625bef95284a075c8dc58d8c246bf884))

## [0.39.0](https://github.com/william0wang/zcode-acp/compare/v0.38.0...v0.39.0) (2026-09-16)


### Features

* choose the initial session mode with ZCODE_ACP_MODE ([#189](https://github.com/william0wang/zcode-acp/issues/189)) ([a1aa2e0](https://github.com/william0wang/zcode-acp/commit/a1aa2e0217386ecabe57d59b33fce0cf783dbea8))
* honor ZCODE_HOME for the config and lazy-session store paths ([#187](https://github.com/william0wang/zcode-acp/issues/187)) ([0593488](https://github.com/william0wang/zcode-acp/commit/059348851a85bb9704c2b68eca91c4f1f3a7fbf9))
* pin the provider and model with ZCODE_PROVIDER and ZCODE_MODEL ([#188](https://github.com/william0wang/zcode-acp/issues/188)) ([6aa8999](https://github.com/william0wang/zcode-acp/commit/6aa8999f72fe2ca35ed3d4bcf05263754c60ba1c))

## [0.38.0](https://github.com/william0wang/zcode-acp/compare/v0.37.3...v0.38.0) (2026-09-15)


### Features

* pass ZCODE_DISALLOWED_TOOLS to the app-server as --disallowed-tools ([#190](https://github.com/william0wang/zcode-acp/issues/190)) ([85ecb4f](https://github.com/william0wang/zcode-acp/commit/85ecb4fa6bf6daecd77efe4bb068864ce6f217e9))


### Bug Fixes

* carry the backend assistantMessageId onto streamed text and reasoning chunks ([#186](https://github.com/william0wang/zcode-acp/issues/186)) ([d346fcf](https://github.com/william0wang/zcode-acp/commit/d346fcf25a6afdc3e489124c5d80f1b1dded633a))

## [0.37.3](https://github.com/william0wang/zcode-acp/compare/v0.37.2...v0.37.3) (2026-09-14)


### Bug Fixes

* pin the zcode dns lookup to ipv4first so localhost ipv4 providers connect ([522cd89](https://github.com/william0wang/zcode-acp/commit/522cd8970ddb077491dd847cd83b47f557588ba3))
* **tui:** pin zcode-acp-martty so the approval popup shows the full request ([bd72cd9](https://github.com/william0wang/zcode-acp/commit/bd72cd9debe36df490b9e5b4d50d868d1db2e841))

## [0.37.2](https://github.com/william0wang/zcode-acp/compare/v0.37.1...v0.37.2) (2026-09-14)


### Bug Fixes

* disable Happy Eyeballs for the zcode launch so slow-edge networks connect ([#182](https://github.com/william0wang/zcode-acp/issues/182)) ([2d1496f](https://github.com/william0wang/zcode-acp/commit/2d1496fbb2676b2eab7211a790432242fae96ad3))
* **goals:** route /goal through the bridge-driven loop so clients see goal progress ([#181](https://github.com/william0wang/zcode-acp/issues/181)) ([357b1e0](https://github.com/william0wang/zcode-acp/commit/357b1e086b18b094b5d229f267eb9d6e575fd92f))
* **mcp:** advertise http MCP support so clients mount http servers ([c7949ec](https://github.com/william0wang/zcode-acp/commit/c7949ec4149c1b63cba09cf00605ed6dcb1ba57d)), closes [#180](https://github.com/william0wang/zcode-acp/issues/180)

## [0.37.1](https://github.com/william0wang/zcode-acp/compare/v0.37.0...v0.37.1) (2026-09-11)


### Bug Fixes

* hold replay batch guard across the history fetch so live turns queue behind replay ([0bf6790](https://github.com/william0wang/zcode-acp/commit/0bf6790a80b3740c6f836a6546ad0cab78e208c1))

## [0.37.0](https://github.com/william0wang/zcode-acp/compare/v0.36.0...v0.37.0) (2026-09-11)


### Features

* **quota:** add Opencode Go monthly window and reset times to the TUI quota dock ([d322fca](https://github.com/william0wang/zcode-acp/commit/d322fcaaa81f14bcf6e47b3f79a621dfeac3ecdd))


### Bug Fixes

* disambiguate colliding builtin model ids in configOptions ([#175](https://github.com/william0wang/zcode-acp/issues/175)) ([c1bb059](https://github.com/william0wang/zcode-acp/commit/c1bb0597c50f8918f42a5b8f4555054ba0bd01f7))

## [0.36.0](https://github.com/william0wang/zcode-acp/compare/v0.35.2...v0.36.0) (2026-09-11)


### Features

* recover auto-mode turns from backend-lost failures (respawn + reload + retry) ([e9ca946](https://github.com/william0wang/zcode-acp/commit/e9ca946f900b4678db5138ba5f3e50f7b2bacbf6))


### Bug Fixes

* skip goal-loop turns when cancelling siblings during backend recovery ([5acd76d](https://github.com/william0wang/zcode-acp/commit/5acd76d17bae08812ea0c0661015c63b72c2dcfc))
* supervise hub proxy keepalive pongs so dead phone links are terminated ([4c8436c](https://github.com/william0wang/zcode-acp/commit/4c8436c594ea108649b96adc54ee8d0aee3ef329))

## [0.35.2](https://github.com/william0wang/zcode-acp/compare/v0.35.1...v0.35.2) (2026-09-10)


### Bug Fixes

* isolate stalled client sends in broadcast so one dead link cannot silence others ([b76fd3f](https://github.com/william0wang/zcode-acp/commit/b76fd3fb74a8249a04fb90bb39633f42f63beaab))
* skip hidden tool-result user messages when computing replay turn starts ([8c77ef2](https://github.com/william0wang/zcode-acp/commit/8c77ef2e1d89c79f97afa45b9bc6038c83184991))

## [0.35.1](https://github.com/william0wang/zcode-acp/compare/v0.35.0...v0.35.1) (2026-09-10)


### Bug Fixes

* gate plan-approval elicitation form to martty so editors keep markdown popups ([0542935](https://github.com/william0wang/zcode-acp/commit/0542935e210f59e683c50fe9c35a024039acab51))
* keep the tail of long paths in permission popup titles ([7be5350](https://github.com/william0wang/zcode-acp/commit/7be53509f65e8bd97550b1ca0a89cfe0b205ab12))

## [0.35.0](https://github.com/william0wang/zcode-acp/compare/v0.34.0...v0.35.0) (2026-09-10)


### Features

* name the terminal tab "project · topic" for martty-hosted TUI windows ([300aa9c](https://github.com/william0wang/zcode-acp/commit/300aa9c9701e1e0f83487c0cf78d00b283931c2d))


### Bug Fixes

* single-flight session resume with hydration settle to stop partial first-entry replay ([aeff59e](https://github.com/william0wang/zcode-acp/commit/aeff59e028710dacce1bcb0986507b79eda6d5b5))

## [0.34.0](https://github.com/william0wang/zcode-acp/compare/v0.33.0...v0.34.0) (2026-09-09)


### Features

* show tool input details in permission popups and route plan approval through elicitation forms ([c7cb6c3](https://github.com/william0wang/zcode-acp/commit/c7cb6c3c7375debb1d751963bfb70b2bd11c4193))

## [0.33.0](https://github.com/william0wang/zcode-acp/compare/v0.32.0...v0.33.0) (2026-09-09)


### Features

* **acp:** forward per-turn token usage on the session/prompt result ([#165](https://github.com/william0wang/zcode-acp/issues/165)) ([cc8124a](https://github.com/william0wang/zcode-acp/commit/cc8124a3e1e8abb386d138a185a2767b39feb9ca))


### Bug Fixes

* **acp:** per-kind replay dedup so GLM thinking reaches the client ([#167](https://github.com/william0wang/zcode-acp/issues/167)) ([b145029](https://github.com/william0wang/zcode-acp/commit/b145029f046f57579ce8aca2c8944052b309867c))

## [0.32.0](https://github.com/william0wang/zcode-acp/compare/v0.31.1...v0.32.0) (2026-09-09)


### Features

* bridge-driven auto loop behind /auto with boundary compaction (ADR-0022) ([b4dde43](https://github.com/william0wang/zcode-acp/commit/b4dde43865d233211291b567132c3479d82c382d))

## [0.31.1](https://github.com/william0wang/zcode-acp/compare/v0.31.0...v0.31.1) (2026-09-08)


### Bug Fixes

* attribute internal turns by turnId, filter unusable providers, shorten terminal fallback ([#163](https://github.com/william0wang/zcode-acp/issues/163)) ([1ee5163](https://github.com/william0wang/zcode-acp/commit/1ee51638b0697638b3b50897afb3a6c8ae1d8262))

## [0.31.0](https://github.com/william0wang/zcode-acp/compare/v0.30.0...v0.31.0) (2026-09-08)


### Features

* **remote:** ordered terminal preference list with chained fallback ([#161](https://github.com/william0wang/zcode-acp/issues/161)) ([04fbf42](https://github.com/william0wang/zcode-acp/commit/04fbf42de76e6dea425b1c4bf814628bf4bc1b41))

## [0.30.0](https://github.com/william0wang/zcode-acp/compare/v0.29.0...v0.30.0) (2026-09-08)


### Features

* **remote:** terminate serve-origin CLI on last close and list skill commands per client ([#159](https://github.com/william0wang/zcode-acp/issues/159)) ([a728a5c](https://github.com/william0wang/zcode-acp/commit/a728a5c7eb0b1f30db681416e39f3fb4cf2207e3))

## [0.29.0](https://github.com/william0wang/zcode-acp/compare/v0.28.1...v0.29.0) (2026-09-08)


### Features

* **remote:** hub staleness detection via dist content fingerprint with automatic upgrade pokes ([#157](https://github.com/william0wang/zcode-acp/issues/157)) ([7e592d5](https://github.com/william0wang/zcode-acp/commit/7e592d55ee5ca5ad25bfcd3849956ee09a715b23))

## [0.28.1](https://github.com/william0wang/zcode-acp/compare/v0.28.0...v0.28.1) (2026-09-07)


### Bug Fixes

* **remote:** keep Ghostty tab incubation alive on a locked screen ([28bb8f7](https://github.com/william0wang/zcode-acp/commit/28bb8f7bac6ebf32ef022ee92b966b956cb69d86))

## [0.28.0](https://github.com/william0wang/zcode-acp/compare/v0.27.3...v0.28.0) (2026-09-07)


### Features

* **remote:** launch Ghostty TUI via AppleScript new tab, bypassing its -e confirm gate ([229da20](https://github.com/william0wang/zcode-acp/commit/229da208887c16cbfa2ddd29910d39941d53ae98))
* **remote:** show phone-created empty sessions in the active list while their CLI bridge lives ([9d19d3e](https://github.com/william0wang/zcode-acp/commit/9d19d3e616e85f9db2aae6b7caa3d4e56895989f))
* **tui:** condense replayed tool records to the most recent turns in the CLI resume replay ([0ee1064](https://github.com/william0wang/zcode-acp/commit/0ee10641112c863011a8afca9ad9977d7bdbf503))

## [0.27.3](https://github.com/william0wang/zcode-acp/compare/v0.27.2...v0.27.3) (2026-09-07)


### Bug Fixes

* **sandbox:** centralize profile dirs under ~/.zcode-acp/sandbox with pid-aware sweeping ([#152](https://github.com/william0wang/zcode-acp/issues/152)) ([6830c4d](https://github.com/william0wang/zcode-acp/commit/6830c4d930a697f9c76922ff08af32bfab498a48))

## [0.27.2](https://github.com/william0wang/zcode-acp/compare/v0.27.1...v0.27.2) (2026-09-07)


### Bug Fixes

* **handlers:** never TTL-prune materialized lazy aliases; distinct evicted-session error ([#150](https://github.com/william0wang/zcode-acp/issues/150)) ([21b0b29](https://github.com/william0wang/zcode-acp/commit/21b0b29f267233bd79e0a4379441b241258f2609))

## [0.27.1](https://github.com/william0wang/zcode-acp/compare/v0.27.0...v0.27.1) (2026-09-07)


### Bug Fixes

* **handlers:** session-scoped /resume elicitation and atomic lazy-alias store ([#148](https://github.com/william0wang/zcode-acp/issues/148)) ([a45d82b](https://github.com/william0wang/zcode-acp/commit/a45d82b456f6e9bee7ec36f3ad503445cc94a80a))

## [0.27.0](https://github.com/william0wang/zcode-acp/compare/v0.26.1...v0.27.0) (2026-09-06)


### Features

* **handlers:** /resume slash command adopts a past session into an empty editor thread ([a24084c](https://github.com/william0wang/zcode-acp/commit/a24084c3b125eecdada4f84470fe3df581e8ffcd))
* **remote:** real session close (backend eviction) and instance shutdown route ([5e457a0](https://github.com/william0wang/zcode-acp/commit/5e457a032185e068f98d70c7b6ff25705c43b4bc))

## [0.26.1](https://github.com/william0wang/zcode-acp/compare/v0.26.0...v0.26.1) (2026-09-06)


### Bug Fixes

* **remote:** bind create TUI to the shared session; quota dock fixes ([#145](https://github.com/william0wang/zcode-acp/issues/145)) ([a613384](https://github.com/william0wang/zcode-acp/commit/a61338497c595fe8eae9ed153963c97f006a90cd))

## [0.26.0](https://github.com/william0wang/zcode-acp/compare/v0.25.1...v0.26.0) (2026-09-06)


### Features

* prefer bun &gt;=1.4 (--smol) for bridge and hub processes with node fallback ([#143](https://github.com/william0wang/zcode-acp/issues/143)) ([4f33d34](https://github.com/william0wang/zcode-acp/commit/4f33d349db7414fd63a49d0b1eebcc4ed9dddfaa))

## [0.25.1](https://github.com/william0wang/zcode-acp/compare/v0.25.0...v0.25.1) (2026-09-06)


### Bug Fixes

* **tui:** keep quota dock resident during turns and show reset as a clock time ([#141](https://github.com/william0wang/zcode-acp/issues/141)) ([df79531](https://github.com/william0wang/zcode-acp/commit/df795313fe9d4de167273bfa7fc7e0699534bd63))

## [0.25.0](https://github.com/william0wang/zcode-acp/compare/v0.24.0...v0.25.0) (2026-09-06)


### Features

* **tui:** resident quota dock + project-bound terminal incubation ([#139](https://github.com/william0wang/zcode-acp/issues/139)) ([f086c51](https://github.com/william0wang/zcode-acp/commit/f086c5183df49a207fd478c96fa7c237b3a98232))

## [0.24.0](https://github.com/william0wang/zcode-acp/compare/v0.23.0...v0.24.0) (2026-09-06)


### Features

* **remote:** name the resumed TUI tab after the conversation ([#137](https://github.com/william0wang/zcode-acp/issues/137)) ([eaa0e5a](https://github.com/william0wang/zcode-acp/commit/eaa0e5ad6ca0361603c9d8856927b07d385e5753))

## [0.23.0](https://github.com/william0wang/zcode-acp/compare/v0.22.0...v0.23.0) (2026-09-06)


### Features

* **remote:** show resumed history immediately in the booting TUI ([#135](https://github.com/william0wang/zcode-acp/issues/135)) ([52592e9](https://github.com/william0wang/zcode-acp/commit/52592e9bad0de37cd188f0b07aace4b1d8a73bff))

## [0.22.0](https://github.com/william0wang/zcode-acp/compare/v0.21.4...v0.22.0) (2026-09-06)


### Features

* **cli:** replace in-house REPL with Martty as the TUI frontend (ADR-0020) ([#133](https://github.com/william0wang/zcode-acp/issues/133)) ([67553be](https://github.com/william0wang/zcode-acp/commit/67553beda9c167326e0927580e4bd5ecb1d113b8))

## [0.21.4](https://github.com/william0wang/zcode-acp/compare/v0.21.3...v0.21.4) (2026-09-06)


### Bug Fixes

* allow pty allocation under the Seatbelt sandbox and surface EPERM denials ([#130](https://github.com/william0wang/zcode-acp/issues/130)) ([aab355b](https://github.com/william0wang/zcode-acp/commit/aab355b14d50e5e473419891ca5c6351aaaec262))

## [0.21.3](https://github.com/william0wang/zcode-acp/compare/v0.21.2...v0.21.3) (2026-09-06)


### Bug Fixes

* decline Start Plan provider runtime headers with a clear reason ([#128](https://github.com/william0wang/zcode-acp/issues/128)) ([f7d6253](https://github.com/william0wang/zcode-acp/commit/f7d6253a83653d86f628b60e2867775a6949d0a2))

## [0.21.2](https://github.com/william0wang/zcode-acp/compare/v0.21.1...v0.21.2) (2026-09-06)


### Bug Fixes

* keep active tools alive past stale freeze ([#122](https://github.com/william0wang/zcode-acp/issues/122)) ([5a5d201](https://github.com/william0wang/zcode-acp/commit/5a5d201af7de67161383487ba3046d89be632610))

## [0.21.1](https://github.com/william0wang/zcode-acp/compare/v0.21.0...v0.21.1) (2026-09-05)


### Bug Fixes

* **remote:** session-create always incubates a visible terminal REPL (ADR-0016 amendment) ([#124](https://github.com/william0wang/zcode-acp/issues/124)) ([8f8ff61](https://github.com/william0wang/zcode-acp/commit/8f8ff61d2972c5507dc03871ae5897b920037f7d))

## [0.21.0](https://github.com/william0wang/zcode-acp/compare/v0.20.1...v0.21.0) (2026-09-04)


### Features

* REPL attaches to live sessions through the hub; fix plan-approval and replay visibility in the CLI ([#119](https://github.com/william0wang/zcode-acp/issues/119)) ([cbd6a7a](https://github.com/william0wang/zcode-acp/commit/cbd6a7a400a93abdab9e1186ea32e168efd33be2))

## [0.20.1](https://github.com/william0wang/zcode-acp/compare/v0.20.0...v0.20.1) (2026-09-03)


### Bug Fixes

* forward authoritative progress during silent turns ([#110](https://github.com/william0wang/zcode-acp/issues/110)) ([4ceff1e](https://github.com/william0wang/zcode-acp/commit/4ceff1e573b54a4d875bf0a4d8ef52e50805e5cd))

## [0.20.0](https://github.com/william0wang/zcode-acp/compare/v0.19.1...v0.20.0) (2026-09-03)


### Features

* **remote:** terminal-REPL session-resume and executing-session listing exclusion (ADR-0017) ([#116](https://github.com/william0wang/zcode-acp/issues/116)) ([f9440eb](https://github.com/william0wang/zcode-acp/commit/f9440eb2ac79b1bdb2eeda8376a3e16f07da2c2f))

## [0.19.1](https://github.com/william0wang/zcode-acp/compare/v0.19.0...v0.19.1) (2026-09-03)


### Bug Fixes

* **hub:** self-relaunch outside the sandbox via launchd when born wrapped ([#114](https://github.com/william0wang/zcode-acp/issues/114)) ([eac374f](https://github.com/william0wang/zcode-acp/commit/eac374fc481f943ed9ea6e904c0196a392f26440))

## [0.19.0](https://github.com/william0wang/zcode-acp/compare/v0.18.3...v0.19.0) (2026-09-03)


### Features

* **remote:** per-project session history and terminal-REPL session-create (ADR-0015, ADR-0016) ([#111](https://github.com/william0wang/zcode-acp/issues/111)) ([95bd694](https://github.com/william0wang/zcode-acp/commit/95bd694d2c1a910dd8e9cdaef05b240e82aa0db1))

## [0.18.3](https://github.com/william0wang/zcode-acp/compare/v0.18.2...v0.18.3) (2026-09-03)


### Bug Fixes

* **sandbox:** batch allow-restarts into one window with cooldown asks and chained continuations ([#107](https://github.com/william0wang/zcode-acp/issues/107)) ([2570a12](https://github.com/william0wang/zcode-acp/commit/2570a12e1ffc1ef87f7e02f23afc8dbe58578304))

## [0.18.2](https://github.com/william0wang/zcode-acp/compare/v0.18.1...v0.18.2) (2026-09-02)


### Bug Fixes

* default-allow well-known system temp trees in the sandbox ([#105](https://github.com/william0wang/zcode-acp/issues/105)) ([161de73](https://github.com/william0wang/zcode-acp/commit/161de73f71c61bedc46a2ae4fa8c2c55da6b9d60))

## [0.18.1](https://github.com/william0wang/zcode-acp/compare/v0.18.0...v0.18.1) (2026-09-02)


### Bug Fixes

* **registry:** skip providers with zero models in provider registry ([#102](https://github.com/william0wang/zcode-acp/issues/102)) ([25fa4f4](https://github.com/william0wang/zcode-acp/commit/25fa4f4b85fa8e47ea757d14da3d70d90a3e36a9))

## [0.18.0](https://github.com/william0wang/zcode-acp/compare/v0.17.2...v0.18.0) (2026-09-02)


### Features

* quit the REPL on bare exit/quit/q without slash ([#100](https://github.com/william0wang/zcode-acp/issues/100)) ([a93987c](https://github.com/william0wang/zcode-acp/commit/a93987c1dc371e1b2d3f10fb5cf3033baf5a9e17))

## [0.17.2](https://github.com/william0wang/zcode-acp/compare/v0.17.1...v0.17.2) (2026-09-02)


### Bug Fixes

* recover sandbox continuation cold starts and stream REPL tool output ([#98](https://github.com/william0wang/zcode-acp/issues/98)) ([82b92c5](https://github.com/william0wang/zcode-acp/commit/82b92c5fd0cbd8b4d2957f168ffff552d46afac2))

## [0.17.1](https://github.com/william0wang/zcode-acp/compare/v0.17.0...v0.17.1) (2026-09-02)


### Bug Fixes

* upgrade npm in release publish job for trusted publishing ([#95](https://github.com/william0wang/zcode-acp/issues/95)) ([2e9b343](https://github.com/william0wang/zcode-acp/commit/2e9b343071c5ea8e4035168af20100c3ea9ebf08))

## [0.17.0](https://github.com/william0wang/zcode-acp/compare/v0.16.2...v0.17.0) (2026-09-02)


### Features

* remote session-create via known projects and headless serve bridges (ADR-0014) ([#92](https://github.com/william0wang/zcode-acp/issues/92)) ([6956442](https://github.com/william0wang/zcode-acp/commit/69564427f8494bfce72456e348bbdbfffa335649))

## [0.17.0] - 2026-09-01

### Added

Remote session-create (ADR-0014): a remote client can start a NEW agent
session in any of the machine's known projects, no editor required.

- `GET /api/projects` (hub, token auth): the known-project list aggregated
  from the App's `tasks-index.sqlite` — every workspace that ever ran a
  session, filtered (system temp trees, `~/.zcode` itself, vanished
  directories) and sorted by last activity.
- `POST /api/instances {workspacePath}` (hub, token auth): spawns
  `zcode-acp serve` — a headless bridge — detached in the project cwd,
  waits for its heartbeat registration, and returns `{id, reused}`. The
  project list gates the create: paths outside it get 403 (a convenience
  bound, not a security boundary — the trust boundary is the token). A live
  serve instance for the same workspace is reused instead of re-spawned.
- `zcode-acp serve` CLI subcommand: the same ACP surface as the stdio
  server minus the editor — spawned by the hub with remote ENV, it
  registers back, serves remote WS clients, and exits after 10 idle
  minutes with no clients and no running turns (ADR-0001's headless
  counterpart). In serve mode `session/new` ignores client cwds and always
  uses the process cwd, pinning the session cwd end to end.
- Registration heartbeats and `/api/instances` now carry an `origin`
  field (`"editor"` or `"serve"`, older bridges default to `"editor"`)
  so remote UIs can label CLI-started instances and the hub can dedupe
  them per workspace.

### Fixed

- A bridge rejected by the hub (401, typically a token rotation it did
  not observe) permanently stopped registering — its sessions vanished
  from remote until the editor window was manually restarted. 401 no
  longer poisons the heartbeat: the bridge keeps retrying every 10s and
  spawns a replacement hub carrying its own token, with exponential
  backoff (60s doubling to a 10min cap) so a mixed-token fleet that
  keeps the stale hub alive cannot churn spawn attempts forever. Once
  the stale hub exits — immediately if the port is free, or via its
  zero-instance idle-exit — the next spawn installs a hub that accepts
  the bridge and everything converges without manual restarts.
- Hardening from an adversarial review of the new remote surfaces:
  - serve-mode cwd pinning now covers EVERY cwd entry point, not just
    `session/new`: a durable lazy-session alias minted with an arbitrary
    cwd on an editor bridge can no longer be resumed on a serve bridge to
    drag it into a foreign workspace (foreign-cwd records read as unknown
    ids; resume/load pin the root and never adopt the backend's returned
    workspace — the value the `/fs` file endpoint scopes to).
  - `POST /api/instances` keeps one in-flight spawn per workspace:
    concurrent creates join the same incubation instead of racing a
    duplicate detached process past the live-instance check.
  - Registration answers that are neither 2xx nor 401 (e.g. the port
    held by a non-hub service) now warn once per stretch instead of
    silently disabling remote discovery.
  - `listKnownWorkspaces(dbPath)` actually opens the injected path —
    `withSqliteRetry` used to hardcode the default tasks index, so the
    parameter only gated the existence check.
  - The known-project list is documented as a convenience bound, not a
    security boundary: bridge-side session materialization also writes
    list rows, so the real trust boundary is the token itself.
- Second adversarial round over the branch:
  - Serve-instance dedupe (and every serve-side workspace comparison)
    now canonicalizes paths via realpath: a whitelist row or registration
    carrying a symlinked spelling previously never matched the serve
    child's resolved process cwd — every create 502'd after 10s and each
    retry spawned another duplicate serve bridge.
  - serve mode also pins `session/list` to the project cwd (a client cwd
    could enumerate sessions in other projects) and refuses to resume or
    load a raw backend session id that lives in another workspace.
  - 401 recovery resets the whole replacement-hub schedule, so a second
    token rotation self-heals at full speed instead of inheriting the
    previous stretch's backoff timestamp.
  - The serve spawn forwards `ZCODE_ACP_HUB_HOST` (parity with
    bridge-side hub spawns) and fails fast on async spawn errors instead
    of burning the 10s registration budget.

## [0.16.2] - 2026-09-01

### Fixed

Second dual Review + Adversary pass over the 0.16.1 commit (pre-publish gate):

- `setting.json` with an empty-string `localePreference` (`""`) read as a
  real preference and masked a valid `locale`; the empty string now reads
  as unset and the effective locale wins.
- A UTF-8 BOM prefix in `setting.json` made `JSON.parse` throw and the
  bridge silently fell back to English; the BOM is stripped before parsing.
- Two more suites asserted English output without pinning
  `ZCODE_ACP_LANG` (`tests/auto-compact.test.ts`,
  `tests/background-tasks.test.ts`) — the same zh-machine redness 0.16.1
  fixed for `mcp-list.test.ts` (6 cases went red per run). Both are now
  pinned to `en`.
- `tests/i18n.test.ts`'s crash-guard loop reused one module instance for
  all five malformed locale values, so memoization short-circuited four of
  them; each value now parses through a fresh module.
- Removed a dead `?? ""` on `resp.error.message` (non-optional) in
  `src/handlers/slash.ts`, and corrected 0.16.1's overstated "import order
  normalized" claim below.

## [0.16.1] - 2026-09-01

### Fixed

Cross-review follow-ups to 0.16.0 (found by a dual Review + Adversary pass):

- Startup crash: a `setting.json` carrying a non-string `locale` (number,
  bool, array, object) threw `TypeError` inside `pick()` — the bridge died
  at `buildAllCommands()` before serving anything. `pick()` now narrows to
  strings, and the settings parse validates both keys.
- The app-locale cache used a null sentinel that a literal `"locale": null`
  punched through — every `messages()` call then re-read and re-parsed the
  settings file synchronously (~6ms each on a large file). Replaced with an
  explicit read-once flag.
- `tests/mcp-list.test.ts` asserted the English `/mcp` card without pinning
  `ZCODE_ACP_LANG`, and its fs mock falls through to the real fs — so the
  suite read the developer's real `~/.zcode/v2/setting.json` and failed 6
  cases on any zh-locale machine. Now pinned to `en`.
- Localized the strings the first pass missed: auto-compact status lines,
  the pre-popup tool_call titles ("Ready to code?", "tool permission (…)",
  "interaction"), the replay "tool call" fallback, background-task card
  titles, and the slash-command error messages (which previously stayed
  English next to localized success feedback).
- `tests/i18n.test.ts` now asserts the nested `slashCommandDescriptions`
  key sets match across languages and cover every static command.
- CHANGELOG wording: 0.16.0's "covers every string" overstated — token-form
  feedback (`✓ /mode = yolo`) and argument hints intentionally stay
  as-is (language-neutral).

## [0.16.0] - 2026-09-01

### Added

- Bilingual user-facing strings (zh/en) with `ZCODE_ACP_LANG` (`zh`/`en`).
  When unset, the bridge inherits the ZCode app's language choice
  (`localePreference`/`locale` in `~/.zcode/v2/setting.json`), then falls
  back to the `LC_ALL`/`LC_MESSAGES`/`LANG` locale, defaulting to English.
  Covers every string the bridge renders to the user in the editor: the
  sandbox permission popup, ExitPlanMode and AskUserQuestion popup labels
  ("Skip", "Skip this question", Include/Skip per option), slash-command
  feedback lines, status/hint lines, the post-allow continuation prompt,
  the changed-files card, the `/mcp` server listing, and the collapsed
  titles built during session/load replay — previously a mix of hardcoded
  Chinese and English. Developer-facing `log()`/`warn()` diagnostics stay
  English; the standalone REPL TUI and the `/quota` card formatter remain
  English-only for now.

## [0.15.0] - 2026-09-01

### Added

- Opt-in Seatbelt sandbox (`ZCODE_ACP_SANDBOX=1`, macOS) confining the
  agent's file writes (ADR-0011): the zcode backend subprocess — and every
  Bash/Edit/Write plus child process it runs — is wrapped in a generated
  `sandbox-exec` profile that denies writes outside the workspace roots,
  `~/.zcode*`, the system temp dir, regenerable tool caches, and the
  per-project allowlist. Reads/execution stay open; deletion is a
  write-class syscall, so `rm` (and every variant of it) is stopped by the
  write denial regardless of the binary performing it. A write outside the
  whitelist surfaces as an `Operation not permitted` in the tool output and
  triggers the editor's permission popup: allow the directory **once**
  (bridge-lifetime) or **always** — persisted by the bridge into
  `<workspace>/.zcode/acp/sandbox.json` (auto-created; the `.zcode/acp/`
  deny island keeps the agent from editing its own allowlist). After an
  allow the backend restarts with the widened profile and the bridge
  auto-continues the interrupted task. `"strictGit": true` in the config
  puts `.git` behind the popup. Verified by `scripts/verify-sandbox.sh`
  (four-state: workspace writable / outside denied / island protected /
  config-allowed honored); two real bugs fell out of that verification —
  SBPL resolves overlapping rules by LAST match (deny carve-outs must be
  emitted after all allows), and every subpath must be realpath-resolved or
  symlinked prefixes (/tmp → /private/tmp) silently fail to match.
- Project-level sandbox switch: `"enabled": true` in
  `<workspace>/.zcode/acp/sandbox.json` arms the sandbox for that project
  without the global env. The template is auto-created with
  `"enabled": false` on first open (discovery without arming); a malformed
  config reads as enabled (fail closed — corruption must not silently
  disarm). A mid-run flip to `true` is applied at the next prompt (the
  unsandboxed backend is killed and respawned; the session reloads via the
  subscribe-recovery path); flipping back drops the wrap on the next natural
  backend respawn.
- Sandbox hardening from adversarial cross-review (all findings reproduced,
  then closed): the profile is generated into a fresh unpredictable dir per
  respawn (O_EXCL) and self-denies its own directory — the previous stable
  $TMPDIR path let a sandboxed agent race the write (full escape), symlink
  it at a victim file, park a FIFO on it (bridge freeze), or occupy it with
  a directory (respawn DoS); symlinked/hardlinked sandbox.json now reads as
  armed with persistence disabled (writing the link target inside the
  workspace pierced the deny island and let the agent edit its own
  allowlist); `/dev/null` is allow-listed (git commit and every
  `2>/dev/null` failed without it); island/strictGit paths get an
  explanatory hint instead of a popup that could never override the
  last-match deny; killing the backend now cancels all in-flight turns
  (other sessions hung up to ~10min on the dead reader); the allow popup
  uses the correct `session/request_permission` wire name with the source
  `toolCall` (the camelCase form was method-not-found on every real
  client, silently disabling the whole dynamic-allow flow); non-object JSON
  configs fail closed; relative `allow` entries are dropped.
- Second-round hardening (re-review found a regression and a fail-open gap,
  both reproduced): the profile dir moved from $TMPDIR to a home-based
  `~/.zcode-acp-sbx-*` mkdtemp — prior sandboxed generations (setsid
  survivors) keep their old allows and could race the write→exec window of a
  TMPDIR-placed profile regardless of name freshness (38–80% full escape);
  a config previously read as armed that then turns unreadable (EACCES,
  ENOTDIR) or vanishes now reads as armed instead of silently disarming via
  the auto-created template; protected-path matching folds case on macOS
  (`.ZCODE/ACP` variants no longer get a doomed popup).

### Fixed

- The dynamic-allow popup never fired for the most common denial shapes
  (found by live testing right after arming): zsh prints redirect denials as
  `zsh:2: operation not permitted: /path` — lowercase with the path AFTER the
  phrase — which the extractor's `path: Operation not permitted` pattern and
  the case-sensitive gate both missed, so `echo > /outside/f` (the standard
  agent write) silently got no ask at all. The extractor now handles the zsh
  redirect form, the Node fs form (`EPERM: operation not permitted, open
'/path'` — quoted paths keep spaces, any libuv syscall name matches, and a
  truncated apostrophe-in-path match is refused rather than allowed to
  persist an over-broad directory), and explicit `./`/`../` relative
  paths, which the handler resolves against the session cwd instead of the
  bridge's own cwd (they differ for remote/hub clients); the gate is
  case-insensitive; read-only tools (Read/Grep/Glob/... — their output
  merely echoes text) are excluded from the scan to avoid phantom asks, and
  asks resolving to $HOME or an ancestor are refused outright.
- Backend respawn (sandbox allow-restart, idle-eviction recovery) restored
  the session via a bare `session/resume`, skipping the provider-registry
  sync and the stale-model repair that the ACP resume/load handlers
  perform — the session history references a model whose provider the
  fresh backend never registered, so every send failed persistently with
  the backend's "历史任务使用的模型已不可用" error (auto-continuation
  after an allow died silently; user messages hung on the send retry).
  `reloadBackendSession` now performs the same sync → resume → repair
  sequence as the ACP paths.
- The post-allow continuation ran as a detached bridge-internal prompt: the
  editor had no pending request behind it, so it showed no running state —
  the respawn+reload window (~7s) read as "it just stopped", any message
  typed there preempted the continuation for real, and only the session/load
  replay later surfaced the orphaned continuation bubble. The continuation
  now chains INSIDE the original `session/prompt` request (wrapper in
  `prompt()`), so the editor's spinner spans the restart and the resumed
  work renders as the same turn; preempt/ESC during the continuation still
  cancels it. The continuation round also emits a status line
  ("[沙箱后端已重启,会话已恢复,自动继续刚才的任务…]") at send-accept, so the
  respawn+reload window no longer ends in an unexplained thinking block.
- Rejection is explicit config, not hidden memory: the popup now offers all
  four ACP kinds — 始终允许 / 仅此一次 / 拒绝一次 / 始终拒绝. "始终拒绝"
  persists the path into the project config's `deny` list (the same ask
  never resurfaces; review or undo by editing the file); "拒绝一次" and
  timeouts/dismissals persist nothing and will ask again — no rejection is
  remembered anywhere but the config.

## [0.14.3] - 2026-09-01

### Fixed

- Turns running silently behind a sub-agent (or any long quiet operation) are
  no longer killed after 120 seconds of stream silence. 0.14.2's deadline
  check probed the prompt lock via `session/goal show` and killed the turn on
  a released or indeterminate lock — but raw-backend probes against the
  Aug-28 app-server proved the prompt lock is not a liveness signal:
  `session/goal show` succeeds mid-turn, and a probe `session/send` is
  accepted (queued as steer input) while the turn runs, because the lock is
  only held during turn finalisation. The deadline now keys on the
  `session/read` projection watermark (contextUsed / totalTokenCount /
  turnCount / currentTurnId), refreshed by the 15-second stall reconcile: an
  advancing watermark proves the backend is still making progress and defers
  the terminal decision indefinitely, and only a watermark frozen for ten
  minutes (STALE_FREEZE_MS) ends the turn — reply fetch first, bounded stop
  as the last resort.

## [0.14.2] - 2026-08-31

### Fixed

- The turn loop's 120-second no-progress watchdog can no longer be kept
  alive indefinitely by a stale backend projection stuck at
  `status: "running"`: projection probes no longer refresh the deadline.
  At the deadline the bridge now probes the authoritative prompt lock via
  `session/goal show` (lock-busy matched by error code 1308, message text
  as fallback). A held lock defers the terminal decision by another 120
  seconds — protecting legitimately long model/tool operations — while a
  released or indeterminate lock ends the turn with the existing bounded
  `max_turn_requests` outcome. Queued events are consumed before a
  deadline decision. (Originally by GuanBear in #83; rebased and adapted
  to the post-#84 cancel machinery in #85.)

## [0.14.1] - 2026-08-31

### Fixed

- REPL live turn: streamed prose now interleaves with thinking and tool
  entries in stream order. Prose segments are flushed as entries whenever
  thinking resumes, a fresh tool row starts, or a plan note arrives —
  previously the whole reply accumulated in a single buffer pinned to the
  bottom of the live-turn tail until the turn ended, rendering later
  thinking/tool entries above earlier prose and letting long replies crowd
  the tail. Whitespace-only thought chunks are ignored as segment
  transitions so they cannot shred prose.

## [0.14.0] - 2026-08-31

### Added

- REPL prompt history: every submit is recorded per project
  (`~/.zcode/acp/repl-history/<sha1(cwd)>.jsonl`, newest 500 kept, runs of
  duplicates collapsed) and recalled across restarts with `↑`/`↓` while the
  completion menu is closed — the first `↑` stashes the live draft and `↓`
  past the newest entry restores it.
- Pasted text is folded to a single line before it reaches the prompt:
  bracketed-paste mode (`?2004`) is armed so ink delivers pastes as one
  chunk, and newlines/tabs inside them (or any multi-character chunk
  carrying a newline, for terminals without `?2004`) become single spaces.
  Previously every newline in a paste submitted mid-paste, firing a
  multi-paragraph paste line-by-line as separate prompts.
- REPL `/new` starts a fresh session without leaving the terminal: the live
  session is swapped client-side for a new `session/new` placeholder
  (config selects reseeded from the response), a divider note marks the
  boundary, and the prompt draft is cleared. A running turn refuses it
  (`esc` interrupts first); it is registered as a one-shot command, so
  picking it in the completion menu executes immediately.
- A live status row while a turn runs — `⠋ working… (12s · esc to interrupt)`,
  phase-labeled thinking/writing/working — re-rendering every second so
  stretches with no streamed output (long tool calls) are visibly alive; the
  old dim "ctrl-c to cancel" line carried no liveness signal. Help lines and
  the input-box hint now advertise `esc` as the interrupt (ctrl-c is quit).
- Interactive REPL (bare `zcode-acp`): an Ink terminal chat over the same
  bridge the editor uses, including slash-command completion with an
  interactive menu, a caret-aware prompt line (arrows/Ctrl-B/F/A/E/U),
  argument-free commands running on pick, and a welcome panel.
- REPL renders via **native scrollback**: completed messages print once
  through ink `<Static>` and belong to the terminal — native smooth
  scrolling, selection/copy, and search work unchanged and history survives
  exit. Only a compact dynamic footer repaints: live-turn tail (capped at
  half the screen), queued-prompt panel, completion menu, prompt box.
- The prompt line wraps across rows with CJK-aware caret placement
  (`wrapEditorLine` + `locateCaret`); input-box growth is reserved in the
  layout so the frame never overflows the terminal.
- `/sessions` picker slides an 8-row window over the full session list
  (position counter plus "N newer above / older below" hints) instead of
  printing every entry; arrows move across the complete list either way.
- Resuming a session replays only its recent tail — last 50 messages,
  turn-aligned via ADR-0003 `_meta.zcode.limit` tail replay — instead of
  dumping full history into scrollback; when truncated, the resume note says
  exactly what was loaded (`showing last 50 of 1234 messages`).
- Pasted or dragged-in content is handled safely: contiguous printable runs
  apply as ONE editor op (`planChunkOps`), control/escape junk is stripped
  before it reaches editor state (`sanitizeInputChunk`), prompts cap at
  20k chars, and unexpected internal errors never kill the UI — they surface
  as an `error absorbed` note while the REPL keeps running (a 5-in-10s
  circuit breaker shuts down only if errors fire every frame).
- Remote turns render live in the REPL (`$/zcode/turnState`), permission and
  question requests answered elsewhere dismiss the local picker via the SDK
  abort signal, AskUserQuestion renders as a structured form picker, and
  ExitPlanMode heads as "plan approval" with the plan text inline.
- The prompt-line status row carries a compact plan-quota readout
  (`5h NN% · wk NN%`) refreshed every 10 minutes; failures hide silently.

### Changed

- `esc` interrupts a running turn whether or not prompts are queued (an open
  completion menu still takes precedence); queued follow-ups drain one per
  stop through the same command parsing as direct submits, so a queued
  `/help` or `/exit` keeps working.
- Config argument menus execute on pick ("enter switches now"), one-shot
  commands run on pick ("enter runs it now"); other completions only fill.

### Fixed

- `esc`/stop now takes effect immediately. The Aug-28 app-server build
  (still reporting 0.16.5) accepts `session/stop` but never aborts the
  in-flight model stream — its own log records every stop with
  `hadActivePrompt: false`, i.e. the generation's abort controller is never
  registered, so the stream ran ~10s past the stop to its natural end while
  the turn loop waited for a terminal event. Digging through the desktop
  app's bundle revealed the stop path the official client actually uses: a
  `v4/command` RPC of type `stop` that asks the runtime to stop the active
  foreground execution (not the broken `session/stop`). The bridge now sends
  that v4 stop alongside `session/stop` — verified live: the generation dies
  the instant the command lands (`turn.completed` in 0.0s, vs +39.7s natural
  drift before). The turn loop also returns `stopReason: "cancelled"` at
  once instead of waiting for a terminal event.
- A follow-up prompt sent right after a cancel/preempt is no longer silently
  dropped. The same backend build accepts a mid-generation `session/send`
  as a steer and discards its input when the old turn finishes (verified:
  only one `turn.completed` ever arrives, for the old prompt). The bridge
  now settles the backend before sending: with the v4 stop the probe sees
  idle immediately; on a backend that honours `session/stop` it polls the
  projection until idle; if a generation somehow survives both stops, a
  `session/close` escalation after a 5s grace tears down the runtime (the
  probe then fails into a session reload). A visible
  `[上一个回复仍在生成，等待结束后发送…]` note explains the wait — bounded at
  90s, still interruptible with `esc`, falling back to a direct send on
  timeout or probe failure. Two edge paths found in review are also closed:
  after a close-escalation reload the bridge re-subscribes the event stream
  (the reload revives the session but not its push — without this the next
  turn runs deaf until the watchdog) and re-baselines the projection differ
  so the cancelled turn's residue is never replayed as the next reply; and a
  send that does land mid-generation is reported at once via the backend's
  `turn.steerQueued` event (`[消息被并入仍在生成的回合，将被丢弃，请重新发送]`)
  instead of hanging silently until the 120s watchdog.
- Pressing ↓ with no completion menu open no longer zombifies the whole UI:
  the setState updater dereferenced a null menu during render, unmounting
  React's tree under ink without any crash signal (found by review,
  reproduced over pty).
- Long pastes no longer crash the REPL: each pasted character used to
  trigger a synchronous ink rerender inside one tick, tripping React's
  nested-update limit ("Maximum update depth exceeded") — reproduced via
  pty with the exact stack.
- Cold-start race: picking a `/sessions` entry while the placeholder
  `session/new` handshake was still in flight let the late fresh session
  overwrite the resumed one; the placeholder is now discarded.
- Resume no longer force-pins a session to the first config.json model
  (faithful model preservation, overlay demoted to one-retry fallback).
- Turns driven from another client (mobile app, second editor) now render
  live in the REPL even when the two hold different ACP session ids for the
  same conversation — the common "fresh REPL session, mobile follow-up"
  path previously stayed completely silent (no live turn, no streaming, no
  completion, while the other client saw everything). Session-scoped
  notifications (updates, turnState, prompt echo) are now emitted once per
  attached session alias.
- ESC (and ctrl-c) now interrupts a running turn immediately. The backend
  ignores `session/stop` (verified against app-server 0.16.5 — the model
  stream runs to its natural end regardless), and the turn loop used to wait
  for that terminal event before reporting cancelled, so the reply kept
  streaming for the whole remaining generation (10s+ observed) while the
  status row kept spinning. The loop now returns `cancelled` at once; a
  follow-up prompt sent during the abandoned turn's finalisation arms the
  turn-attribution gate so the residue is dropped instead of bleeding into
  the new reply. REPL hint copy now advertises esc as the interrupt
  ("esc interrupt") instead of ctrl-c.

## [0.13.0] - 2026-08-26

### Added

- REPL interactive completion: typing `/` opens a command menu (↑/↓ move,
  enter or tab picks the highlighted entry, esc dismisses). Picking `/model`,
  `/mode`, or `/thought` opens the config options in the same menu (current
  one marked `●`); the next pick inserts the value and a final enter sends
  the switch — no hand-typed ids. Enter only sends an exact form: a full
  non-config command (`/exit`) or a config command with its exact value.
  REPL-local `/help` and `/exit` stay in the menu (merged with the
  bridge-advertised commands) and in `/help` output.
- REPL startup welcome panel: version, session directory, seeded config, and
  key hints render above the fixed prompt box (agent-CLI style); the first
  prompt pushes the panel into native scrollback.
- zcode CLI auto-discovery: resolution is now `ZCODE_BIN` → `zcode` on `PATH`
  → the `zcode.cjs` bundled inside the ZCode desktop app (standard install
  locations for macOS/Windows/Linux). Bare `zcode-acp` works in a terminal
  without editor-provided env; `ZCODE_BIN` is only needed for custom installs.

### Changed

- REPL prompt renders as a full-width rounded box; the `model · mode ·
thought` status row moved inside the box (bottom), with a right-aligned
  key-hint.

### Fixed

- The bridge no longer crashes with an unhandled `'error'` event when the
  zcode CLI cannot be spawned (ENOENT): the spawn failure now fails requests
  with a JSON-RPC error and logs an actionable hint (install/PATH/`ZCODE_BIN`).
- Rapid double ctrl-c — the two keys can arrive coalesced in one input chunk,
  which ink delivers without `ctrl` set — now exits the idle REPL; a
  multi-line paste submits every line instead of dropping the first (stale
  closure read the pre-chunk value).
- Opencode Go quota percentages keep 0.1 precision (72.6% no longer renders
  as 73%).

## [0.12.0] - 2026-08-25

### Added

- Unified CLI entry `zcode-acp` (ADR-0007): bare invocation opens an
  interactive Ink REPL (streaming output, tool rows, arrow-key permission
  picker, config parity with editor dropdowns); `hub` and `quota` moved under
  it as subcommands. The old standalone `zcode-acp-hub` and `zcode-quota`
  bins were removed. Without a TTY (pipes, Windows editor shims) a bare
  invocation falls back to the stdio ACP server so editor configs keep
  working; `zcode-acp repl` errors instead of silently falling back.

## [0.11.9] - 2026-08-24

### Added

- `POST /api/instances/{id}/sessions/{sessionId}/rename` (body `{"title"}`):
  renames a session from a remote client. The bridge pins the title
  (`title_overridden=1` in the App's tasks-index), updates discovery, and
  broadcasts `session_info_update` so attached editors update live. Proxied
  by the hub alongside the existing close route.

### Changed

- Session titles are now set exactly ONCE, from the first prompt, the moment
  it is sent — instead of on the first `end_turn`. A message interrupting the
  first turn can no longer steal the title (the preempted turn ended
  `cancelled` and never reached the title block). After the one-shot title, no
  automatic path revises a session title; a manual rename is the only later
  modifier. `updateSessionTitle` no longer writes the auto title into
  `meta_json.title` of a user-renamed row (the App may read either field, and
  the write could visually revert the user's rename).

## [0.11.8] - 2026-08-23

### Added

- `?dl=1` on the file byte path switches `Content-Disposition` from `inline`
  to `attachment`, so WebViews that implement a DownloadListener (the Android
  app routes these into the system DownloadManager) download instead of
  navigating to the file.

## [0.11.7] - 2026-08-23

### Added

- `POST /api/upgrade`: a remote client can trigger the hub's own staleness
  check; the hub restarts onto the on-disk code only when it judges that code
  newer than itself (a newer `package.json` version frozen-at-start
  comparison, or any `dist/**/*.js` mtime later than process start — so a
  rebuild without a version bump counts). The client never decides the
  restart. The daemon re-spawns itself from disk before exiting; bridges
  re-register on their next heartbeat, and a respawned hub starts after the
  newest dist mtime so the check cannot loop.

## [0.11.6] - 2026-08-23

### Added

- Remote file downloads carry a `Content-Disposition` filename: the byte
  path's URL basename is always "file" (the real name lives in a query
  param), so browser direct-downloads saved nameless. Responses now send
  `inline; filename="…"; filename*=UTF-8''…` (RFC 6266/5987 — non-ASCII
  names survive via the `filename*` form, the ASCII fallback degrades to
  underscores). Line windows (viewer-internal partial views) stay unnamed.

## [0.11.5] - 2026-08-22

### Fixed

- `session/load` always replays the current todo list: the shared
  per-session differ only fires PlanUpdate on plan CHANGE, so a re-attaching
  client (the mobile app always re-attaches) never learned a plan a previous
  client had already seen. The load path now runs a throwaway differ whose
  "**none**" sentinel makes diffPlan always emit, while the shared differ's
  full diff still runs for its mark-seen side effect (turn completion must
  not re-emit replayed history).
- Regression test in `tests/load-plan-replay.test.ts` (fails without the
  fix: a second load emits no PlanUpdate).

## [0.11.4] - 2026-08-22

### Fixed

- Session file roots are backend-authoritative: `session/load`·`resume` no
  longer adopt the client's cwd as the session root (a remote App derived
  its cwd from the hub instance list and fell back to "/" whenever that list
  was stale, hijacking the /fs file browser to the filesystem root and — via
  `projectCwd()` — poisoning the instance's advertised workspace for every
  later load). The root now comes from what the bridge recorded at creation,
  corrected by the backend's own `session/resume` result
  (`session.workspace.workspacePath`); a client cwd is only consulted at
  `session/new`, and "/" is never accepted as a root anywhere.
- `/fs` defense in depth: a session whose recorded root resolves to "/" is
  refused (403) — a polluted record can never widen remote file access to
  the whole filesystem.
- `projectCwd()` picks the most recently active session's cwd (insertion
  order was arbitrary across load timing) and skips "/" entries entirely.
- Tests: `tests/session-cwd.test.ts` (client-cwd trust boundary, backend
  workspace adoption, polluted-entry healing) + a /fs root-"/" refusal case
  in `tests/remote-file-endpoint.test.ts`.

## [0.11.3] - 2026-08-22

### Fixed

- Sessions evicted from the backend no longer break prompting or load empty:
  the zcode backend evicts idle resident runtimes (~10min idle timeout plus
  an LRU cap), after which every session-scoped RPC fails with
  `Session is not active` (-32004). The bridge now self-heals on every entry
  point — `session/prompt` reloads via `session/resume` and retries the
  subscribe once (re-baselining the differ so turn completion doesn't replay
  history), `session/load`·`resume` stop trusting a stale loaded-verification
  flag (5-minute TTL, `BACKEND_RESIDENT_TTL_MS`), and `ensureRealSession`
  reloads stale mappings for config/slash/extension calls (skipped while a
  turn is in flight, fail-safe on reload failure).
- Tests for the eviction recovery paths in `tests/session-eviction.test.ts`.
- Troubleshooting guide: dedicated `Session is not active` (-32004) entry,
  corrected the subscribe timeout retry numbers.

## [0.11.2] - 2026-08-20

### Fixed

- Plan/todo panel lag: the backend writes the projection's todos
  asynchronously after the tool-result event, so a single read at result-time
  races that write and intermittently sees the stale list.
  `dispatchPlanIfChanged` now re-checks once after a 600 ms delay when the
  todos signature is unchanged, before giving up.
- Tests covering the 0.11.1 audit-fix batch (settle-once, turn-idle grace,
  plan re-check) in `tests/audit-fixes.test.ts`.

## [0.11.1] - 2026-08-20

### Fixed

- Interaction forwards settle exactly once: a throw during the forward
  (adapter on malformed params, a failing notification send) now degrades to
  a decline reply instead of leaving the zcode request unanswered, leaking
  the reannounce-dedup entry, and refreshing the turn loop's no-progress
  timer until the turn hangs. The turn loop also contains
  handleServerRequests throws instead of dying.
- Hub: expose `X-Zcode-First-Line` via `Access-Control-Expose-Headers` so
  cross-origin file viewers can read the line-window header; guard the WS
  upgrade dial window against a client socket that dies mid-dial.
- `dispatchConfigChanged` looks config options up by id instead of array
  index (the build order was a hidden contract).
- `waitForTurnIdle` gains a 30 s lock-watching grace: past it, a successful
  probe counts as released, so a turn finishing between probes or backend
  error-message drift no longer spins the full timeout into a false
  `__lockTimeout`.
- `pendingTurns` keyed `number | string` (JSON-RPC ids); corrected two
  stopSent comments that claimed cross-turn dedup.

## [0.11.0] - 2026-08-20

### Added

- Reconnect resend of undecided interactions: a `session/request_permission` /
  `elicitation/create` fired while a remote client was offline (or dropped
  mid-wait) is re-sent to that client once its `session/load` /
  `session/resume` completes — the reconnect catch-up — after a 300 ms delay
  so the replay renders first. Every interaction wait is now tracked as a
  cross-attempt first-response-wins race: the re-send joins it, and losing
  attempts are aborted (`$/cancel_request`), dismissing leftover dialogs on
  the other clients. A wait interrupted by turn cancel or timeout now also
  dismisses the client's still-open popup. Protocol behaviour documented in
  docs/PROTOCOL.md (interaction routing).

## [0.10.0] - 2026-08-20

### Removed

- `session/steer`, `session/rewind`, `session/rewindCascade` ACP extensions
  and the `/steer`, `/rewind` slash commands. The zcode app-server removed
  these RPC methods in 0.16+ (verified live against 0.16.3: `-32601 Method
not found`); steer/rewind moved to the v4 conversation API, which the
  bridge does not speak. External usage was near zero (no standard ACP client
  calls these non-standard methods), and on 0.16+ they only ever returned
  errors. `session/fork` remains the checkpoint-branching alternative.
  Docs refreshed to a 0.16.3 audit: PROTOCOL.md version table, BACKLOG.md
  (new `session/send` params, `workspace/hooks/trustGrant`,
  `interaction/browser*`, v4 protocol family), README compatibility matrix.

## [0.9.0] - 2026-08-20

### Added

- Remote session close (ADR-0006): `POST /api/instances/{id}/sessions/{sessionId}/close`
  retires a conversation from remote discovery once the editor tab that owned it
  is gone. The hub byte-proxies to the bridge's loopback
  `POST /sessions/{id}/close`, which drops the in-memory summary so the session
  vanishes from `/status` and the next heartbeat. A session with a running turn
  answers `409` (cancel the turn first); an unknown session answers `404`. The
  bridge cannot observe which sessions still exist on the editor side, so close
  is self-healing instead of destructive: any later prompt or `session/load`
  that touches the conversation re-arms the entry and it reappears in discovery
  — an editor-side tab that is actually alive cannot be closed out from under
  it.

## [0.8.0] - 2026-08-20

### Added

- Plain-HTTP endpoints for remote clients, replacing the full ACP WebSocket
  round-trip for account quota and session running status (ADR-0005).
  `GET /api/quota` on the hub queries the usage APIs directly — quota is an
  account-level concern, so it works with zero bridges alive — with a ~30s
  TTL cache and in-flight dedupe; the response body is identical to the
  `account/usage_stats` ACP method, which stays available for attached
  editors. The bridge serves `GET /status` (in-memory `pendingTurns`
  derivation, no backend RPC, safe to poll at 1–2s), byte-proxied by the
  hub at `GET /api/instances/{id}/status`; the heartbeat's `sessions[]`
  also carries a coarse `status: "running" | "idle"` so `/api/instances`
  renders a running indicator for free. Both layers are additive — an
  older hub drops the field, an older bridge omits it.

## [0.7.1] - 2026-08-18

### Fixed

- New sessions appear in remote discovery within one heartbeat of their
  first prompt instead of only after the first turn completes: the turn
  start now marks the session active (previously the activity flag was set
  only in the prompt's finally, so a minutes-long first turn kept the
  conversation invisible in remote lists the whole time). Until the
  backend's auto-title lands, the entry carries a provisional title from
  the first line of the prompt.

## [0.7.0] - 2026-08-18

### Added

- Replayed `<task-notification>` blocks (background task / sub-agent
  completion notices injected by the harness as standalone user messages)
  now arrive as collapsed `tool_call` updates (`_meta.zcode.collapsed` kind
  `task-notification`) with the decoded `<summary>` line as the title,
  instead of a wall of XML pseudo-user text.
- Compaction markers survive replay: on backends that tag compaction
  products with `semantics.kind: "compact_summary"`, the replayed summary
  collapses under the store's own title (`Compact summary`, collapsed kind
  `compact`) instead of the generic `Context handoff` — the bridge's live
  🔄/✓ auto-compact notices never enter backend history, so this card is the
  durable record that a compaction (auto-compact included) happened there.

### Fixed

- A prompt sent from one client now streams to the others as a
  `user_message_chunk` echo (messageId prefixed `uprompt_`, prompting client
  excluded — it renders its own outgoing message locally). Previously a turn
  driven from the editor or a remote attach appeared on the other clients
  without the user message that started it. Verified live: the bridge
  already broadcasts thought/text/tool updates to every attached client,
  both directly and through the hub proxy; the user's prompt text was the
  one piece that never left the prompting client.

- Replayed tool calls now carry their payload: history tool parts hold the
  invocation input and result text under `state`, but the replay only sent
  title/status — expanding a replayed Read/Edit/Bash call in a remote client
  showed an empty body. The tool_call update now attaches input (JSON or raw
  string) and the backend-truncated output as content blocks, and takes the
  title/status from `state` (the previous top-level reads never matched, so
  titles fell back to the bare tool name).
- Replay no longer leaks hidden harness plumbing: synthetic messages the
  backend marks `transcriptVisibility: "hidden"` and that fit no collapse
  shape (plan-file reference reminders and similar) were replayed verbatim
  as `user_message_chunk` walls of text; they are dropped now, matching the
  backend's own transcript visibility.

### Changed

- Remote discovery session entries are now deduped across instances at the
  hub (freshest `updatedAt` wins, then newest instance). Several bridges of
  the same project can hold the same live conversation — a leaked bridge's
  copy can no longer surface as a duplicate entry that opens empty; the
  hub's dedupe picks the bridge actually driving the session. The listing
  keeps two gates: conversations must be currently running (live in the
  advertising bridge) and accessible (resolvable and resumable through it).
  A `session/list` RPC per heartbeat enriches live entries with the store's
  authoritative title and a cross-bridge `updatedAt`, degrading to
  summaries-only on failure. Advertised ids stay the editor-facing ACP
  session ids so a remote attach shares the editor tab's live stream.
- Removed the 0.5.1 heartbeat availability probe (`session-liveness.ts`) and
  the `unavailable` summary flag: live measurements showed the backend
  serves full `session/messages` in 35–120ms (the probe's 3s timeout branch
  never fired in production logs), and taking a session over in a second
  backend does not invalidate the first backend's copy — the probe's premise
  did not hold and its per-heartbeat RPCs were pure overhead. Duplicate
  protection now lives in the hub's cross-instance dedupe.

## [0.6.0] - 2026-08-18

### Added

- Read-only session file access over hub-proxied HTTP (ADR-0004). The bridge's
  loopback endpoint serves `GET /fs/list` and `GET /fs/file`, scoped to each
  session's cwd (`path.resolve` + `realpath`; `..` segments and symlink escapes
  are rejected), and the hub byte-proxies them at `/api/instances/{id}/fs/*`
  behind the existing token — no new port, and the hub still holds no path
  semantics. Files stream with `Content-Length` and an extension-based
  Content-Type; `offset`/`length` serves byte windows (206 + `Content-Range`),
  `line`/`limit` streams text windows (`X-Zcode-First-Line`) with O(limit)
  memory, so arbitrarily large logs are windowable. `initialize` advertises the
  capability as `agentCapabilities._meta.zcode.fs`. Contract:
  `docs/REMOTE-CLIENTS.md`. Also fixes `session/resume`/`session/load` never
  recording the session cwd, which the new endpoint relies on.

### Changed

- Replayed harness plumbing now arrives as collapsed `tool_call` updates
  instead of `user_message_chunk` walls of text: context-handoff summaries
  (title "Context handoff", one per compaction) and resume-rewritten tool
  transcripts ("Called the X tool with the following input…", title
  "X · <first input value>"). `tool_call` is the one ACP update kind every
  editor folds by default, so Zed/JetBrains collapse them with zero client
  opt-in; the full text rides the tool_call's content block and
  `_meta.zcode.collapsed` keeps its `kind` semantics
  (`context-handoff`/`tool-transcript`). Contract: `docs/REPLAY-GUIDE.md`.

## [0.5.1] - 2026-08-18

### Fixed

- Remote discovery no longer lists sessions the bridge cannot serve. When a
  project window restarts, the editor can leak the old bridge process; the new
  bridge takes the session over via the durable alias store, but the leaked one
  kept advertising it in every heartbeat — remote clients saw the same session
  twice, and the stale copy opened empty. Before each 10s heartbeat the bridge
  now probes its idle advertised sessions with a `session/messages` RPC: an
  error or empty answer hides the session from discovery (and clears the stale
  backend-loaded stamp so a later `session/load` re-runs the resume RPC), and a
  non-empty answer restores it. Freshly-active sessions and sessions with an
  in-flight turn are trusted without a probe. List membership now means
  "openable" (`docs/REMOTE-CLIENTS.md`).

## [0.5.0] - 2026-08-18

### Added

- Turn running state for re-attached clients: `session/load`'s `replayMeta`
  now carries `turnActive` (snapshot at attach time), and every prompt emits a
  `$/zcode/turnState` notification (`{ sessionId, running }`) at turn start and
  end (failures included) — so remote clients that did not send the prompt
  (re-attached mobile, second editor) can show and restore the running
  indicator. A preempted turn's exit reports `running: true` while the
  preempting turn is in flight. Clients that ignore the notification (Zed) are
  unaffected. Contract: `docs/REPLAY-GUIDE.md`.

## [0.4.0] - 2026-08-17

### Added

- Replayed context-handoff summaries ("This session is being continued from a
  previous conversation…") now carry `_meta.zcode.collapsed` on the
  `session/update` notification so capable clients can render them folded
  behind an expand control instead of as pseudo-user text. The full text stays
  in the chunk; clients that ignore `_meta` (e.g. Zed) are unaffected.

## [0.3.2] - 2026-08-17

### Fixed

- Replay now also strips harness tool-usage reminders that the backend stores
  WITHOUT `<system-reminder>` tags (TodoWrite/Read nudges followed by the
  todo-list dump) — verified against live `session/messages` payloads, they
  previously replayed verbatim and rendered as user input. Matching anchors on
  the nudge's stable opening signature and closing sentence, so real user text
  before or after the block survives.
- Replay now deduplicates history entries that share a message id — the
  backend can return the same message at multiple non-adjacent positions
  (observed in a live payload: 21 of 42 messages were duplicates), and every
  copy was replayed, rendering identical paragraphs twice. Each id is kept
  once, at its original position with its latest content.

## [0.3.1] - 2026-08-17

### Fixed

- Remote discovery no longer lists never-used sessions: an editor restart
  auto-resumes its stored placeholder, materializing an empty backend session
  that was pushed to the hub and opened empty on remote clients. Sessions now
  appear in `/api/instances` only after real interaction (a prompt turn, a
  load with replayable history, or an adopted stored title).
- `session/load` no longer skips the backend resume RPC for a session whose id
  mapping exists but was never loaded into the current backend subprocess
  (re-registered from the durable store, or left behind by a failed resume).
  The backend only serves messages for loaded sessions, so the replay came
  back empty — an older conversation opened blank on a remote client while
  other sessions worked. Liveness is now tracked explicitly
  (`backendLoadedSessions`), and `session/messages` errors are logged instead
  of silently replaying nothing.

## [0.3.0] - 2026-08-17

### Added

- Remote access (opt-in via `ZCODE_ACP_REMOTE=1`): the bridge serves the same
  `AgentApp` on a loopback WebSocket endpoint alongside stdio. A multi-client
  broadcast registry fans notifications out to every attached client; requests
  are first-response-wins with loser cancellation. The bridge's lifetime still
  follows the stdio editor (ADR-0001).
- `zcode-acp-hub` daemon: machine-level singleton providing token auth,
  instance discovery, and byte-level WebSocket proxying — no session state,
  no ACP semantics (ADR-0002). Bridges register every 10s as a heartbeat;
  entries prune after a 30s heartbeat TTL or immediately on
  `GET /api/instances?probe=1` (on-demand liveness). The hub idle-exits after
  10 minutes and is re-spawned on demand; a version handshake restarts a stale
  hub when a newer bridge registers.
- Tail replay: `session/load` accepts `_meta.zcode.limit` and returns
  `replayMeta`; `session/load_earlier` pages backwards with an opaque cursor
  (Proposal 0001 / ADR-0003). Client UI guide: `docs/REPLAY-GUIDE.md`.
- `account/usage_stats` non-standard ACP method exposing plan quota
  (GLM Coding Plan + Opencode Go) to remote clients; failures degrade
  gracefully so clients can hide the quota UI (Proposal 0002).
- Remote client integration contract: `docs/REMOTE-CLIENTS.md`.

### Fixed

- Slash-leading prompts that are not advertised commands (e.g. `/Users/me`)
  are neutralized and sent as plain text instead of hard-failing the backend
  turn and wedging the session.
- Replayed user messages strip harness `<system-reminder>` blocks (and drop
  reminder-only messages), so clients never render them as user input.
- Stored session titles are adopted on load/resume so hub discovery lists the
  backend's titles.

## [0.2.0] - 2026-08-16

### Added

- Auto-compact (`src/config/auto-compact.ts`): when context usage exceeds the
  `ZCODE_ACP_AUTO_COMPACT_THRESHOLD` env var (absolute token count, e.g.
  `240000`), the server automatically invokes `session/compact` after each
  successful `end_turn` to free up context before the next prompt. Disabled by
  default (0/unset). Best-effort — failures are logged but never break the
  prompt response.
- Process watchdog (`backend/client.ts`): a detached child polls the bridge
  pid every 2s and SIGKILLs the zcode process group if the bridge disappears
  without running its signal handlers (Zed force-kill on reconnect, crash,
  OOM). Closes the orphan-zcode gap that `close()` cannot cover on SIGKILL.
- Per-command `input.hint` on `available_commands_update`, so editors can
  pre-fill the slash command input. Skills with an `argument-hint` frontmatter
  are hinted too.
- `server.lastMode` map recording the mode value advertised to the client,
  used by the new mode reconciliation.
- `.node-version` pinning node 22 for fnm.
- ACP Registry compatibility: `initialize` now advertises an agent-type
  `authMethods` entry (`zcode-credentials`) declaring that the bridge reads
  the GLM API key itself from `~/.zcode/v2/config.json` — no editor-side
  credentials are required. The registry CI rejects empty `authMethods`, so
  this is required for submission. Submission assets live under
  `registry/zcode-acp-server/` (`agent.json` + `icon.svg`).
- ZCode extension resources exposed to the editor: skills, init/plugin
  commands, and friendly errors for TUI-only commands (#18).
- Sub-agent and background-task events are synced to the ACP client;
  background Bash tasks render as badge-labelled launch cards (#21, #23).
- TODO/plan updates are pushed on tool completion instead of waiting for the
  turn to end (#20).
- Drag-and-drop attachments (text files and images) are forwarded to the
  backend as `session/send` attachments, including binary drops (#24, #26,
  #39).
- Custom third-party model providers: the provider registry from
  `~/.zcode/v2/config.json` is pushed to the backend, and model switching
  routes per-provider credentials (#27).
- Elicitation forms revamped for free-text input (#30).
- `/quota` slash command plus the standalone `zcode-quota` CLI (watch mode,
  heat-colored progress bars) for GLM Coding Plan usage (#10, #13, #40).

### Fixed

- `/mode` and `/thought` slash commands now emit `current_mode_update` and
  `config_option_update`. Previously they switched the backend mode but never
  notified the editor UI, because slash commands return `end_turn` and bypass
  the turn-completion reconciliation. `/model` UI state syncs after a switch
  too, and `/goal` routes through the extensions path (#36).
- In-turn `EnterPlanMode`/`ExitPlanMode` now trigger mode reconciliation at
  turn completion (`emitModeIfChanged`), since they bypass `session/setMode`
  (#31, #32).
- `session/new` no longer hangs ~15s against ZCode CLI ≥ 0.16: the bridge
  auto-replies to the new `session/requestRuntimePreferences` request during
  `session/create` (#38, closes #41). ACP session creation is also lazy —
  `session/new` returns immediately and the backend session materialises on
  first use — and `session/resume` retries absorb the backend cold-start
  window (#28, #29, #38).
- Cancel-then-send hang: after a stop (or a new prompt preempting one), the
  next `session/send` retries while the backend still reports "prompt is
  running", using the backend's prompt lock as the single readiness signal,
  instead of failing immediately or blocking on bridge-side guesses (#48).
- Cross-turn event contamination: a new prompt no longer consumes the previous
  turn's leftover events (including its `turn.completed`); events observed
  before the new turn's own `turn.started` are gated, and content produced
  while no listener was attached is replayed at turn completion (deduplicated
  per backend message id) (#48).
- Server-request abort storm: interaction racers now tear down their
  timers/listeners once settled, and requests arriving after a cancel are
  declined inline instead of looping forward→abort→re-emit (#48).
- Stop semantics: events the backend produces after a stop that didn't take
  effect are still displayed (the backend is the source of truth within a
  session) rather than silently drained (#37, #48).
- Thought-level vocabulary root cause: the provider registry and the
  `runtimeModel` overlay carry full model definitions (reasoning variants →
  `levels`/`defaultLevel`, context window, label), restoring the real
  max/high/low dropdown on materialised sessions and across resume/switch —
  previously the backend fell back to the apiFormat's 2-state
  enabled/disabled (#48). Pending sessions derive their current model and
  thought level from the enabled provider (#47).
- The spec-spelled `session/set_mode` request is routed alongside the
  camelCase form (#46).
- Client-provided `mcpServers` (ACP `session/new`/resume) are forwarded to the
  backend's session create/resume (#43).
- Server→client requests (permission, elicitation) are routed by sessionId,
  preventing cross-session popup leaks (#12); popups abort cleanly on turn
  cancel or timeout and wait for the user instead of auto-declining (#22,
  #35).
- Transient `turn.failed` responses are retried and degrade gracefully (#33).
- Bash terminal output sends only the stdout delta, preventing replay (#14,
  #15); tasks-index rows and the 3.3.0 protocol stay in sync with the ZCode
  App, and slash-command pushes harden against transient failures (#11, #25).

### Changed

- `SLASH_COMMANDS` rewritten: command names dropped the `/` prefix,
  descriptions reworded.
- `package.json` no longer declares `packageManager`; pnpm is managed via the
  local environment (corepack/fnm).
- Removed the empty `agentCapabilities.auth: {}` from the `initialize`
  response; the auth story is now carried by the new `authMethods` entry.
- Default model fallbacks updated to GLM-5.3 and extracted into shared
  constants; new prompts preempt an in-flight turn without waiting for the old
  turn's loop to exit.

## [0.1.0] - 2026-07-04

Initial release: a standalone TypeScript ACP server bridging the headless
ZCode app-server to ACP-compatible editors (Zed, JetBrains).

### Added

- ZCode subprocess client with reader-loop multiplexing and process-group
  isolation.
- Event-stream listener (`session/subscribe` + `session/event`).
- Event translators + projection differ with dual-path deduplication.
- Bash terminal protocol (2-notification split: `terminal_output` +
  `terminal_exit`).
- Interaction adapter: `requestPermission`, `ExitPlanMode`, `AskUserQuestion`
  — preferring `elicitation/create` (form mode) when the client declares
  `clientCapabilities.elicitation.form`, falling back to per-question
  `session/request_permission`.
- Session lifecycle + extensions: `fork`, `rewind`, `rewindCascade`, `goal`,
  `compact`, `steer`, `cancelBackgroundTask`, `setMode`, `setModel`,
  `setThoughtLevel`, `updateRuntimeModelConfig`.
- Slash command interception (`/compact`, `/goal`, `/fork`, `/rewind`,
  `/steer`, `/model`, `/mode`, `/thought`).
- `configOptions` + runtime model overlay (resumes use the active provider's
  OAuth creds).
- tasks-index sqlite sync (Node ≥ 22 `node:sqlite`, best-effort).
- Slash commands advertised 50ms after the session response so the client
  state machine is ready (`sendAvailableCommandsDeferred`).
- Interaction request timeout (600s) with turn-cancel polling — a user
  pressing stop during a popup no longer waits for the full client-response
  window.
- Initial `usage_update` on `session/resume` and `session/load`.
- ESLint + `lint` script, `typecheck` script, GitHub Actions CI.
- `CONTRIBUTING.md`, `CHANGELOG.md`, full `docs/` (Architecture, Protocol,
  Development, Troubleshooting).

### Fixed

- `buildSnapshot` flattens `todoGroups` as a **list** (it was read as a single
  object); the plan list is no longer empty on `session/load` and
  `PlanUpdate` is correctly emitted at turn completion.
- Cached reannounce replies use `sendReply` (`{id, result}`) instead of
  `notify` (`{method, params}`).
- Shutdown triggers on stdin-close and backend-death (no orphan processes).
- `thought` configOption metadata: category `thought_level`, lowercase options.
- `set_config_option` returns the full `configOptions` array.
- Usage fallback uses `contextUsed || totalTokenCount || 0` (not `??`).
- `pollEvent` no longer delivers events to settled (zombie) waiters.
- Async backend `close()` correctly reaps the process group.
- Turn completion runs `differ.diff()` to emit `PlanUpdate`.
- `Edit`/`Write` structured diffs are dispatched immediately.
- Stable plan signatures (sorted keys) prevent spurious `PlanUpdate`.

### Changed

- `engines.node` is `>=22.0.0` (the bridge requires `node:sqlite`).
- `package.json` declares `files`, `repository`, `keywords`, `types`,
  `packageManager`.
- Deferred command notifications and the cancel poll use `unref()` timers so
  they cannot keep the event loop alive.
