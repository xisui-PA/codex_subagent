# Parallel workflow verification record

Single maintained verification chronology for the parallel workflow, consolidated
on 2026-12-02. The earlier dated report
`docs/review-remediation-verification-20261201.md` is no longer a separate file:
its full substantive content is preserved below under
[Review remediation follow-up (2026-12-01)](#review-remediation-follow-up-2026-12-01).
The latest results come first; the older dated records are preserved below with
the scope boundaries they stated at the time.

## Current status (2026-12-02)

- The extension version is **0.4.0** (`package.json`).
- The workflow is **experimental, default-enabled and configurable**. The six
  User-scoped toggles `taskBoard.enabled`, `taskBoard.messaging.enabled`,
  `isolatedViews.enabled`, `resources.enabled`, `isolatedViews.runners.enabled`
  and `isolatedViews.integration.enabled` default to `true`; only an explicit
  User Settings change turns one off, and a repository setting cannot. The
  resource budget `resources.storageMB` defaults to `8192`
  (advertised range 64–1048576 MB).
- Enabled defaults never mean automatic work: no dispatch, acceptance or apply
  happens on its own, and command approval is never inherited. Keep the defaults
  unless an explicit User preference or the task requires disabling one; see
  [the operating guide](parallel-workflow.md).
- Live **POSIX execution has still not been observed**. CI is configured to run
  the two concurrent benchmarks on Ubuntu with Node 22 and to upload their JSON
  evidence, but that configuration was only parsed locally; no remote CI run has
  been triggered or observed, and CI success is not claimed. The 15 skipped
  platform/privilege tests in the latest run are POSIX or privilege cases.
- Corrected on Windows: the concurrent-pool, storage-census, directory
  publication, candidate-supersession, cleanup-authority and editor-prerequisite
  defects, plus the three findings fixed on 2026-12-02. This is historical
  correction and Windows validation evidence, not full verification of the
  current revision on every platform.
- Known limits stay open: Windows-only validation, no live POSIX host/process
  pass, and - for the latest 2026-12-02 checks - no packaged VSIX, install,
  publish or new-host run (the 2026-12-01 record does include real
  installed-VS-Code host passes). Benchmark and host fixtures script the model and
  approval policy, so their results say nothing about provider answer quality or
  approval-dialog behaviour; that limit belongs to those fixtures, not to every
  worker use.

## Order of records

| Date | Section | Subject |
| --- | --- | --- |
| 2026-12-02 | [Latest review fixes](#latest-review-fixes-2026-12-02) | Three review findings fixed, combined validation on overlay revision 0 |
| 2026-12-01 | [Review remediation follow-up](#review-remediation-follow-up-2026-12-01) | Windows remediation of the November concurrent-pool failure and real-repository measurements |
| 2026-11-24 | [Review corrections](#review-corrections-2026-11-24-local-2026-11-25-utc) | Instruction and derived-metric corrections after the 11-23 runs |
| 2026-11-23 | [Dated record (2026-11-23)](#dated-record-2026-11-23) | Original executed runs, open failure and scope boundaries |

## Latest review fixes (2026-12-02)

Short follow-up for the latest actual review fixes and their validation. It adds
no new performance measurement and no new platform result; the complete command
strings are not duplicated here.

### What was fixed

Three review findings were fixed, on two source submissions that were combined
and validated together:

1. Exclude the local `.artifacts` directory from the VSIX through an explicit
   `.vscodeignore` policy, proven by a real VSCE collector regression test with a
   negative control.
2. Preserve task validation audit history across rework separately from fresh
   active acceptance verdicts (64 archived / 16 active), with immutable retained
   result references and atomic refusal on overflow.
3. Describe the resource Settings as **enabled by default** (wording fix only;
   defaults and policy fields preserved).

Source submissions: history
`8df53922aa4b897de5ae40d89031d0e37bb2c946370791ae28f300c59ccee73c` version 38
(8 files, 114 focused tests) and packaging
`f3d3d26e5fb40178562bead5a94501ac3607b2067885bd9743aa8e2eb4a72eb7` version 9
(focused revision 8 passed 9/9). They were composed into seed `57d6552c`,
integrated and applied by attempt
`4a01188e434f4843a9da3815b2476ed1a1498831790947eda030c5af81b140c1` at
2026-12-02T09:18:40.901Z, with 11 applied files and no conflicts. The sealed
candidate used for validation was
`91cc333a979ef7c5a2fcb8ff9e233a60cf24a308ac3ed2f730ad44932e97e7a7`
version 1, "composed seed 57d6552c validation, overlay revision 0".

### Validation

Validation of the exported source revisions ran as **8 exact combined commands**.
Every command performed a fresh offline `npm ci --ignore-scripts`, the production
build, the test build and one TAP group; **only command 1** additionally ran
`typecheck` and `lint`. Commands 6–8 are **three name-pattern partitions** of
`tests/resource-governance.test.cjs`. The exact command strings and partitions are
recorded in `.artifacts/fix-review-040-20261202/verification.json` under
`validation.commands`; they are referenced, not copied.

| Item | Observed |
| --- | --- |
| Tests | 1355 total, 1340 passed, 15 skipped, 0 failed, 0 cancelled |
| Static checks | typecheck, lint, production webpack build, test TypeScript build all passed |
| Runner results | every result succeeded, drained and unchanged; 8 result refs recorded |
| Input revision | exact input revision 0 on the composed seed |
| Post-apply | production build, test build and `git diff --check` passed |
| Hash check | 153 baseline hashed files, 11 applied hashed files, 0 mismatches |
| Defaults | preserved (`0.4.0`, six User toggles default `true`, `storageMB` 8192) |
| Live VSIX collector | 20 files, 0 artifact entries, required runtime files present |

Per-command TAP counts: 2/2, 327/321 (6 skipped), 187/186 (1 skipped), 372/364
(8 skipped), 277/277, 47/47, 45/45, 98/98. Board tasks
`bf1d9d032e92411d9479e220f4016d17`, `6a5513e2351442d298ca7bab01143f54` and
`be7b62d8318f49689302c3ff97482331` were accepted (each revision 6) after the
frozen commands drained.

The packaging "collector file count" is the real VSCE collector's file list,
recorded in `.artifacts/fix-review-040-20261202/live-vsix-file-list.json` at
2026-12-02T09:19:20.946Z. It lists 20 files, **zero** `.artifacts` entries, the
expected runtime files (`dist/extension.js`, `dist/relay.js`) and the six default
`enabledDefaultFlags` with `storageMB` 8192. That list is a collector listing,
not a packaged installer: no VSIX was packaged or installed.

### Provenance and limits

- Primary provenance: `.artifacts/fix-review-040-20261202/verification.json`
  (SHA-256 `79bfb8a812260373e71ff343f1b781e20e8892ecc9b21cecf34059cccc21778f`),
  with its `live-vsix-file-list.json`, `results/` result JSON files,
  `source-hashes-before.json` and `expected-source-hashes.json`.
- These are retained local session evidence, not guaranteed checkout assets.
- Corrections recorded by that manifest: earlier filtered history runs and a
  scratch-log-import result stay in worker history but are not the selected
  validation evidence; the unfiltered final history checks and complete combined
  checks supersede them. An initial integration candidate request with an
  unsupported label was rejected by the schema before any effect and was
  corrected. Neither failed attempt is relabelled as passing.
- Limits (from the same manifest): Windows validation only; the 15 skipped tests
  are platform or privilege cases, and documented POSIX host/process checks
  remain unverified; the workflow remains experimental. The real VSIX collector
  was checked, but **no packaged VSIX, install, publish or new host run** was
  performed, and no POSIX pass is claimed.

## Review remediation follow-up (2026-12-01)

Consolidated from `docs/review-remediation-verification-20261201.md` (removed on
2026-12-02 after this content was preserved). Dated 2026-12-01 and kept as
history: it is the Windows correction evidence for the November concurrent-pool
failure recorded below, not a full verification of the current 2026-12-02
revision, and its scope statements keep the wording in force on that date.

Windows validation for the parallel-worker review fixes. In that run the workflow
was **experimental and opt-in**: live POSIX checks have not been run in this
session. User flags and production capacity defaults were not changed by that
run.

The implementation corrects the production storage census race, new-directory
publication, candidate supersession, cleanup authority and editor prerequisites.
The panel now reviews immutable private checkpoints, and New Worker offers a
guided governed startup. Directory removal/rename and file/directory type changes
remain unsupported; publication never recursively deletes a directory.

### Executed checks (2026-12-01)

| Check | Result |
| --- | --- |
| Comprehensive build and tests, `npm test` | Exit 0; 1,309 tests, 1,294 passed, 15 skipped, zero failures |
| Final private-review, panel, startup and census checks | Exit 0; 16 passed. Includes the final BOM-preserving text-preview change after the comprehensive run |
| Real installed VS Code extension host | Workspace, empty and locked profiles passed. The workspace profile passed again after the final integration-source safety correction |
| Final production build | Exit 0; webpack compiled successfully |
| Final lint, typecheck, diff check and workflow YAML parse | Exit 0 for each |
| Windows lowercase TEMP/TMP fixture regression | Exit 0; original fixtures canonicalize temporary roots before indexing broker stores |
| Synthetic end-to-end benchmark, capacity 3 | Exit 0; snapshot, workers, real local dependency installs, integration, validation and publication completed |

The actual host launcher needed the installed Code.exe path and an execution
outside the Windows sandbox. The sandboxed attempt failed at Electron startup
because of AppContainer access, before extension tests ran. No ACL or VS Code
setting was changed. See the retained failed-start logs beside the passing logs.

### Real repository measurements (2026-12-01)

The fuller validation profile copied 167 current repository
files (6788909 bytes) and its real lockfile into a temporary
project. Three governed workers shared one immutable snapshot. Every command ran
offline npm ci, TypeScript compilation and its own subsystem suites. Each fresh
installation contained 149502579 bytes;
all nine command stages exited 0. Every result was drained, imported no changes
and validated overlay revision 0. All three task records were explicitly accepted.

Pool capacity was 3 with a configured work ceiling of 2. Driver timestamps prove
**two commands actually executing concurrently**. The round took
215.51 seconds including workflow and review
overhead. No sequential baseline was requested for this fuller profile, so it
has no speedup claim. The report retains each exact runner result, command,
input-file hash, lockfile hash, snapshot identity and script hash. Its measured
input digest is `d619c7b1d55462d01c258c6f570e51fd8bccdde2a0c6e0506cceb4a9e234272a`. The final BOM preview adjustment
was checked separately and is not retroactively included in that measured input.

The earlier quick-check probe is retained as a negative performance result:
parallel 197.36 seconds, sequential
176.93 seconds, ratio
0.896. Only one command was executing at a time in that
probe, despite a configured ceiling of 2. Its experiment status is failed for
that concurrency criterion; all six fresh installs, compiles and test groups
passed. Short jobs can lose to control-plane, materialization and accounting
overhead. The fuller profile adds real subsystem validation, with no synthetic
sleep or busy work to manufacture overlap.

The first repository harness attempted evidence adoption while a sibling still
held a storage fence and was refused by nonblocking admission. The harness now
collects all peer command/checkpoint outcomes before sequential review. Another
retained diagnostic used a regression fixture before its release-state correction.
Neither failed attempt is relabeled as passing. Budget defaults were not raised.

### Remaining platform work (2026-12-01)

There is no live Linux runtime on this machine. CI is configured to run both
concurrent benchmarks on Ubuntu with Node 22 and to upload their JSON evidence
alongside the existing full tests. That configuration was parsed locally; no
remote CI run was triggered or observed, so no CI success is claimed. POSIX
execution remains pending, and the workflow stays experimental.
The real-repository benchmark scripts the model and approval, so it measures
workflow machinery and real builds/tests rather than model inference throughput.

HISTORICAL note: "opt-in" above, the unchanged flag defaults and the
configuration-only CI statement describe 2026-12-01. CI execution was never
observed remotely, and current defaults differ (see
[Current status](#current-status-2026-12-02)).

### Evidence and provenance (2026-12-01)

All artifacts below are under the named local review directory. Complete observed
check metadata is in `.artifacts/address-review-20261201/verification.json`. Worker histories and
SHA-verified checkpoint exports were preserved before the historical
user-approved direct fallback; the unfinished concurrency draft was not applied.
Original failed benchmark reports and their retained temporary namespaces remain
diagnostic data. Successful benchmark namespaces were removed after their results
were copied.

| Artifact | SHA-256 |
| --- | --- |
| `.artifacts/address-review-20261201/full-suite-complete.log` | `59d8fd684b9daaf4a2769f06bc78987ebc4f08da85549abe1d8505cbec6ef55b` |
| `.artifacts/address-review-20261201/final-ui-focused.log` | `a5957c1bc9e2c2ea65242755f34757a50c5b5debe86be55faa24b92a9e061004` |
| `.artifacts/address-review-20261201/host-tests-unsandboxed.log` | `b59ae48075f40f116fdf53a12ca3b7820e17ff363b3c2108d8e160b48893bd50` |
| `.artifacts/address-review-20261201/host-workspace-final.log` | `1001242e889f21ba05ebfd51fbc896483a1bcff6a508ad2705a1c4aa193581ba` |
| `.artifacts/address-review-20261201/capacity3-fixed.json` | `fb9bcbc56ed2c41915ae015ddf7f305a3e41e5de8abb7468623f442f3dc3ffff` |
| `.artifacts/address-review-20261201/repository-benchmark-verified.json` | `2d71d7a51ef85a2b538b235b47cc45c187f16631978346f42beb2f1f277eafc8` |
| `.artifacts/address-review-20261201/repository-benchmark-final.json` | `64e0ee31f6ed55b08da62f9c204f09401441555916c8bffe9f003195b33390c9` |
| `.artifacts/address-review-20261201/final-static-checks.json` | `675ad13ab792ecd4f100d653606692f1901d3fd4088dc4d6b03524789e1a537b` |
| `.artifacts/address-review-20261201/windows-temp-case.log` | `b01ded4a0b5fed764bc26bf71cc6acae379607ea61d7c62e15fc0da4ca794c1c` |

These are retained local session evidence, not guaranteed checkout assets. An
earlier, separate follow-up record also lives in
`.artifacts/fix-followup-20261201/` (`verification-results.json`,
`closeout.json`); it is not expanded here.

## Dated record (2026-11-23)

HISTORICAL. The text below is the original 2026-11-23 record, preserved
verbatim in substance. Its status line, "all flags `false` by default",
"experimental and opt-in" and release disposition describe that date and are
**not current facts**; see [Current status](#current-status-2026-12-02).

Dated record for the opt-in parallel workflow. Report date is 2026-11-23 in
America/Los_Angeles; raw runs were captured on 2026-11-24 UTC, so raw log
timestamps are one day later. The record names inputs, artifacts and hashes, and
keeps executed results separate from the scope boundaries stated at the end.

Status: **experimental and opt-in.** Features stay behind their User settings,
all `false` by default. No package version and no capacity default changed in
this work. No Git commit was made. Release disposition is unchanged: no release
while the concurrent-pool failure below is open and while the missing platform
checks are outstanding.

## Inputs

| Input | Value |
| --- | --- |
| Node.js | 26.13.0 |
| npm | 12.2.2 |
| Git | 2.56 |
| VS Code | 1.146 (installed at `C:\Program Files\Microsoft VS Code\Code.exe`) |
| OS | Windows 10.0.26300.9974 |

Subjects reviewed and applied: guidance seal `parallel-workflow` version 65
(`codex-subagent://submission/b70ea870ac6351ac08d104f6841096ecc5b67bcdf788ece3db87cb86b5faa37d/156aa4b89a066920f28161ebf5cd24a0ed0b6a46723d18a7e657c55f9abde91b/65`)
and benchmark submission version 87, whose README revision is hash
`d48c720336fab152e486df885077d6af16c1330c3efe849a28b290a1cd4f6739`. The
benchmark script itself is identified by file SHA-256
`e731fed9d07478df4055cf42ec05875b441f463c0c858b30aceb4943001c5ef9`; that value
is a script hash, not a Git object and not a commit. Metrics and raw hashes live
in the benchmark README, which this record links instead of duplicating.

## Review corrections (2026-11-24 local; 2026-11-25 UTC)

HISTORICAL correction evidence added after the 2026-11-23 runs. It records what
changed at that time and does not re-verify the current 2026-12-02 revision.

Three accepted review findings were corrected after these runs. They change one
derived metric's calculation and instruction text only; no runtime behavior, cap
or historical number changed.

- `benchmarks/parallel-workflow.cjs` now reports
  `pool.effectiveConcurrentWorkRunners` as the smaller of the local and the
  aggregate work ceiling
  (`min(capacity - (capacity > 1 ? 1 : 0), runnerCapacity - serviceReserve)`),
  matching `src/resource-governor.ts`. The recorded benchmark tables were produced by
  script SHA-256 `e731fed9…` and remain **historical**; they were not re-run, and
  their observed effective work concurrency of 1 is unchanged.
- Blocker wording now states that blockers gate the board's start, submission and
  acceptance transitions in every board task, while automatic execution gating
  covers only governed create-bind-start workers. A worker bound with only the
  board and view flags can still perform a private edit while blocked, so the
  coordinator must withhold send, resume and dispatch itself.
- Line-ending wording now separates `patch_file` old/new-text normalization from
  the verbatim whole-file `write_file`, where the caller retains BOM and EOL
  responsibility.

New focused checks for these corrections are recorded in
`.artifacts/fix-step7-20261124/result.json`. No benchmark performance number,
historical artifact hash, cap or platform check was re-measured or relabelled.

## How to reproduce

Commands are the repository's own documented scripts.

```sh
npm ci
npx tsc -p tsconfig.json --noEmit
npm run lint -- --ignore-pattern .artifacts/**
npm run build          # production webpack build
npm test               # build + build:test + node --test "tests/*.test.cjs"
npm run test:host      # real installed VS Code; set VSCODE_EXECUTABLE if needed
```

The focused workflow case runs as
`node --check tests/parallel-workflow.test.cjs && node --test tests/parallel-workflow.test.cjs`.
Benchmark procedures and flags come from the benchmark README at the revision
above.

## Executed results

| Check | Artifact | Observation |
| --- | --- | --- |
| Host integration, real installed VS Code extension host, all three profiles (workspace, empty, locked) | `.artifacts/step7/host-strict-final.log`, SHA-256 `a3f095a94f8ac437e36bba80bfb2d9e63ad809d5e3a289c359c7abb714e018bc`, written UTC 2026-11-24T07:15:41.819Z | PASS, exit 0, no timeout, no SIGTERM, cleanup success. This is a new run whose source differs from the earlier one; the hash matches the old log only because the launcher emits the same fixed three pass lines |
| Host test sources actually tested | `tests/host/parallel-workflow.cjs` `0aa022854b893ddf059af413fdd48b19e4713cc8db5c4109b52cc5645d8ef37e` (LF), `tests/run-host-tests.cjs` `3ef322b0e50ff954436a4e1f0c8a7798608ab81588dc093c9d84b5efd46a260e` (CRLF), `tests/host/index.cjs` `78518c3b61a22d4f6e56cb4120b93b3237090da4db50a72b43f0f827389e656a` (CRLF) | Hash-verified content of the strict run. The index and launcher edits are comment-only corrections: only the model and approval policy are scripted, and only unset scenarios select all while an explicit empty value rejects; `onError` is now collected everywhere and the host asserts an unfiltered empty error list |
| Targeted host lint and syntax | `.artifacts/step7/lint-targeted-host-r5.log`, SHA-256 `1980b3707136dbb1fb1eeb31e785527098ed7229dbb77d764ecb24475330d1f7` | `npx eslint` on the three host files and `node --check` each exited 0 |
| Superseded host log | `.artifacts/step7/host-all-r5.log` | Earlier host run, kept only as history; every host statement in this record now refers to the strict run above |
| Final focused gate | `.artifacts/step7/flow-v53-gated-r3-strict-errors.log`; test file SHA-256 `9d0b6724a5db9993db500bde62776a5551a956c4f0f9e6c0e7536e9e91fd6113` | `node --check` plus `node --test` exited 0 with no timeout: 1 pass, 0 fail, 0 skip; test 47726.1314 ms, total 47880.0533 ms |
| Focused case, earlier pre-gate variant | `flow-v53-focused-r7-final.log`, SHA-256 `cf1436bfad3259a4db504c36a91d43b9bf58f706aaca3a3c6315fc3516cd1310` | Passed 1/1 in 47.158 s on the pre-gate variant; superseded by the gate above |
| Typecheck | `.artifacts/step7/typecheck-r2.log` | `npx tsc -p tsconfig.json --noEmit` exited 0 |
| Repository lint | full lint log | `npm run lint -- --ignore-pattern .artifacts/**` exited **1** with 19 errors: 2 in generated `.test-build` output, 17 on pre-existing tracked lines. Full lint is **not** green. No step-7 benchmark or new-fixture lint error appears in the full log; the one affected tracked edit is the `src/engine.ts` instruction header, and its offending `prefer-const` line 1349 is unchanged |
| Targeted fixture lint | `.artifacts/step7/lint-targeted-r2.log` | `npx eslint` exited 0; the log was written at 07:07:02.722Z and covers the strict test file `9d0b6724…`, so it applies to the final fixture |
| Portable suite | `.artifacts/step7/npm-test-r1.log` | Summary COMPLETE: 1261 tests, 1246 passed, 15 skipped, 0 failed, 0 cancelled, 203331.987 ms. The artifact predates only the stronger Node diagnostics assertion and the strict host file change, and the host helper is not part of the `node --test` glob, so the passing focused gate above covers the remaining difference and no source changed after the comprehensive build |
| Suite groups g1–g4 | `.artifacts/step7/suite-g1.log` … `suite-g4.log` | Each group passed with a normal exit 0 |
| Suite groups g5, g5a | `.artifacts/step7/suite-g5.log`, `.artifacts/step7/suite-g5a.log` | Completed with 0 failures, but the invoking tool also hit its timeout |
| Production webpack build | `.artifacts/step7/build-dist-r1.log`, SHA-256 `4f69d27fe66e9d429770bd626943fc2f1eee903aca2ba15577e6818adad50dc4` | Exit 0 |

The full-suite invoking command hit its 120 s deadline and was terminated with
SIGTERM; the run then completed, and its COMPLETE 203331.987 ms summary is the
recorded outcome. Completion of the artifact is recorded, while a green tool exit
is not claimed for that invocation. The same applies to g5/g5a.

The final focused gate asserts the unfiltered `state.errors` array is empty, so
no keyword filter can hide a diagnostic. The gate holds physically before the
second command is queued, waits for the started marker, and releases only inside
the owned runner; cancellation never releases the gate.

What the host suite exercises: real extension API wiring for User settings,
snapshots and editor content, the broker, physical Windows runners, and
publication with its journal. Model responses and the approval policy are
scripted, so this record claims no provider answer quality and no
approval-dialog behaviour. The launcher writes only the three emitted pass lines
on success and prints verbose host internals only on failure, so no full verbose
host log is claimed.

## Coverage of the focused fixture

One workflow drives: two governed workers isolated before their first model call,
a structured contract plus its board agreement, private edits, an exact composed
dependent seed, retained producer version results, a bounded pool, combined
integration evidence with accept and apply preserving intervening notes and
replay edits, a gated queue with cancellation, a reloaded uncertain attempt that
is never replayed, and legacy compatibility. Node process behaviour and the
physical Windows runner are real; the reload and cancellation orchestration is
driven by deterministic fixtures rather than a live crash.

The new focused case does **not** exercise quarantine or
`subagent_runner_cleanup`; its gate cleanup is test scaffolding, not runner
recovery. Quarantine retention, drain proof and cleanup reclamation are covered by
the existing runner and resource suites inside the full portable test run above,
and that coverage is mostly unit-level rather than a live end-to-end crash. The
operating guide's recovery instructions describe the implemented behaviour and
are unchanged by this record.

POSIX execution is unavailable here: no WSL, no live Linux and no macOS. Existing
POSIX branches are skips or fixtures, never a live pass. The 15 skips of the
portable suite break down as 12 POSIX-only cases, 1 file-symlink privilege case,
and 2 shell or process-group platform skips.

The host run removed its own temporary directories. One earlier pre-retry
profile is deliberately retained at
`C:\Users\suixi\AppData\Local\Temp\cw-host-KOLBDF` with 8 files after an `EBUSY`
on `exthost.log`, and the owner report records it. That retained cleanup artifact
is separate from the three-scenario PASS: the pass result does not imply every
temporary directory was removable.

## Benchmark observations

Numbers, per-scenario tables and raw hashes are in the benchmark README at the
revision above. What that run established:

- **Smoke, 40 sources, 2 workers, capacity 2:** workflow 44.478 s, normal exit 0.
- **Default, 600 sources, 4 workers, capacity 2:** workflow 135.191 s, process
  136.458 s, complete with status ok in the artifact, while the wrapper hit its
  120 s SIGTERM. Again an artifact completion, not a normal green exit.
- Speedups 0.95 and 0.742, effective work concurrency 1 at a root capacity of 2
  with a service reserve of 1.
- Lease totals are 6 for smoke and 10 for default, and each total includes the
  serial baseline. Per lease, the fresh non-linked installed dependency measured
  5375 B with a tiny dependency `node_modules` of 5690 B and a tarball of 1019 B
  captured with no outside path. Pack runs once before the snapshot and is
  excluded from the timer; the archive is materialized per lease and installed
  afresh.
- Storage for the default scenario: 614 files and 2,654,592 B captured, snapshot
  built in 3.058 s, view store 2,876,945 B, overlay 1655–1656 B per worker.

Scope: a synthetic non-Git fixture with an offline tiny npm archive, no
inference, no network and no large dependency tree. No cap was raised and no disk
quota was applied.

## Open failure: concurrent pool

A capacity-3 attempt on the same 600-source/4-worker scenario failed with exit 1
after 49.750 s. Two of four producer commands succeeded, drained and left the
view unchanged; the remaining producer commands and the integration stage were
not reached, so **no throughput result exists for that scenario**
(`benchmark-parallel-pool-no-baseline.json`, SHA-256
`2ce5798051c9551ea0ab0bd39a142584b024084be035f524e42a1d6c5bbb34e7`).

The origin review recorded an `EPERM` on a directory scan of another lease during
cleanup (`windows-eperm-origin-review.json`, SHA-256
`90a91bf1fb9cf6ec60a617ad4e3100ebfbf5093d7d0761af16752d8d703c8f7d`). The
leading hypothesis is a whole-store storage census racing cleanup. The original
filesystem stack is unavailable, so the cause is **unproven** and no specific
throwing call is asserted. Both admitted leases were released with no quarantine
and no orphans, so the release path held; the cause stays a release concern until
proven.

HISTORICAL follow-up: the 2026-12-01 section above records the Windows correction
evidence for this failure. The November failure and its unproven cause are kept as
executed history and are not relabelled as passing.

## Owner report and process observation

The final owner report `.artifacts/step7/flow-executable-owner-r5.json` is
COMPLETE, written at actual UTC 2026-11-24T07:15:56.711Z. It records the strict
host run, all four final identities with their commands and log hashes, and the 15
skip entries. Its predecessor `flow-executable-owner-r2.json` (UTC
2026-11-24T07:07:34.718Z, hash prefix `d08e68a4`) covers the earlier state, and
`flow-executable-owner-r4.json` (SHA-256
`b791a359a34402d88bd8bd6c8d7d8d09aea5adb2798d2c2fe807918d06b5f45e`) carries the
owner-side process-identity review. Full hashes for the r5 report belong to the
final review manifest, so no complete value is stated here.

The final Node fixture remains `9d0b6724…` with its 47.8800533 s focused pass.
Targeted lint of that fixture was captured at 07:07:02.722Z, after the strict
patch, so the final fixture has a passing targeted lint and no test-lint item
remains open.

A separate parent read-only, unsandboxed Win32_Process inspection at
2026-11-24T07:09:39.7219727Z found 0 matching `node --test`, host-launcher or
benchmark commands, and mutated no process; it is retained as
`coordinator-process-observation.json`. A first attempt through restricted CIM was
denied, and that empty result was discarded; the second read succeeded with
`ErrorActionPreferenceStop`. That supports only what it observed: no matching
top-level verification command was running at that instant. It is not an
all-descendants OS proof, and the source-worker process count of 10 before and
after is likewise not full OS identity proof. Owned isolated commands prove
Job-Object drain separately, through their stored results. All queues were drained
when the primary stopped.

## Scope boundaries

HISTORICAL - the scope boundaries recorded on 2026-11-23. They are not current
status statements; see [Current status](#current-status-2026-12-02) for the
current picture. The concurrent-pool item was later corrected on Windows (see the
2026-12-01 section); POSIX remains pending.

Executed results above stand as recorded, with no pending report, process proof or
targeted-lint item. What remains are known release concerns, not missing evidence:

- the capacity-3 concurrent-pool `EPERM` failure and its unproven cause;
- unavailable live POSIX execution;
- repository lint at 19 pre-existing errors, and the non-green wrapper exits on
  the long suite and benchmark invocations;
- scripted model and approval policy in the host suite, which says nothing about
  provider answer quality or approval-dialog behaviour.

Release disposition: experimental and opt-in until the concurrent failure is
resolved and the missing platform checks are done.

## Evidence retention

`.artifacts/step7/*`, the origin review and the benchmark JSON are retained local
session evidence. They are not guaranteed to exist in a checkout, so a reader who
needs them must obtain them from the session that produced them; they are
referenced by name and hash only.

## What this record does not claim

No claim of live POSIX execution, provider answer quality, approval-dialog
behaviour, a raised capacity default, a raised disk quota, or a verified release
of the parallel workflow. The workflow stays experimental and opt-in.

(HISTORICAL closing scope of the 2026-11-23 record. On 2026-12-02 the flags
default to `true` and the concurrent-pool failure has Windows correction
evidence; POSIX remains unverified. See
[Current status](#current-status-2026-12-02).)
