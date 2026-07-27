#!/usr/bin/env node
// @ts-check
// Atomic board commands for the component lifecycle. The working-tree revert is manager-owned.

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { loadEnv, modeOrThrow } from './config.mjs';
import { normalizeLocalPath } from './contention.mjs';
import { chunkArgs, makeIgnoreProbes, runGit } from './git-io.mjs';
import { parseJsonArg, runEntry } from './cli.mjs';
import {
  BASELINE_GREEN_FILE,
  DIFF_VERDICT_FILE,
  GATE_VERDICT_FILE,
  RECEIPT_FILES,
  WIRED_PASS_DIR,
  wiredPassFileName,
} from './config-core.mjs';
import { errorMessage } from './errors.mjs';
import { assertJsonObject, readJSON, writeJSONAtomic, writeBytesAtomic } from './fs-io.mjs';
import { readBoardStrict } from './board-io.mjs';
import {
  assertComponentScope,
  captureComponentScope,
  changedSinceCapture,
  componentScopePath,
  workingTree,
} from './component-scope.mjs';
import { withManagerLock } from './manager-lock.mjs';
import {
  acceptComponent,
  assertCheckpointUnlocked,
  beginVerification,
  canonicalCardIds,
  claimComponent,
  clearKeptFiles,
  declineCards,
  lockedCardIds,
  requeueComponent,
  sameIdSet,
} from './wave-state-core.mjs';

const usage =
  'usage: wave-state.mjs claim <wave> <cardIds-json> | verifying <results-json> | accept <cardIds-json> | requeue <cardIds-json> <critique> | wontfix <cardIds-json> <reason> | checkpoint';

// runEntry (cli.mjs): a held manager lock, a corrupt board, an unresolved mode, or a bad config
// reports as the clean `✗ <message>` diagnostic every board command prints, never a raw stack.
runEntry(() => {
  const { BOARD, CONFIG, CURRENT_BATCH, REPO, STATE_DIR } = loadEnv();

  // Verdict receipts: verify-gates.mjs writes the gate verdict whenever it computes a component
  // verdict (code mode), check-wired.mjs writes one per-card pass file under the wired-pass
  // directory (both modes), and assert-diff.mjs writes the diff verdict on its green run
  // (mode-invariant, consumed by `checkpoint`). `accept` consumes and deletes its receipts;
  // `requeue` voids a bounced attempt's receipts
  // (they vouched for work the revert discards, so a retry must earn fresh ones); `checkpoint`
  // sweeps any leftovers from a reverted component. The names are the config-core.mjs constants
  // shared with the writers; the sweep iterates RECEIPT_FILES (the complete set, owned there
  // beside them) so a receipt type added later cannot be voided here but missed in reconcile's
  // sweep, or vice versa. rmSync is recursive because the wired entry is a directory. The
  // baseline-green receipt (verify-gates.mjs --baseline) is deliberately OUTSIDE this sweep:
  // `claim` CONSUMES its guarantee (see the gate below), so voiding it here would refuse every
  // claim the moment it ran; only `checkpoint` and reconcile retire it, each explicitly.
  const GATE_VERDICT = join(STATE_DIR, GATE_VERDICT_FILE);
  const BASELINE_GREEN = join(STATE_DIR, BASELINE_GREEN_FILE);
  const removeReceipts = () => {
    for (const name of RECEIPT_FILES)
      rmSync(join(STATE_DIR, name), { force: true, recursive: true });
  };

  // Accept runs on proof wherever a machine receipt exists; only the JUDGE leg differs by mode.
  // Visual mode's judge verdict is the manager's browser judgment (there is no machine verdict to
  // check), but code mode has one, so its `accept` refuses to run on trust alone. The WIRED leg
  // is machine-checked in BOTH modes (check-wired.mjs writes its tree-stamped per-card receipt
  // mode-invariantly; assertWiredReceipts is the shared gate). The receipts prove the checks
  // actually ran green for THIS locked component AND for the exact working tree accept is about
  // to record as done. The writers stamp the tree hash (component-scope.mjs workingTree) at
  // receipt-write time; accept recomputes the hash here (the CLI owns the git fact, the pure core
  // stays git-free) and refuses on any mismatch, so an owned-file edit landing after the checks
  // passed can never ship unverified bytes under a receipt that vouched for a different tree.

  // The per-card WIRED leg of the accept gate, shared by both modes: every locked cardId must
  // have a <stateDir>/wired-pass/<card>.json (check-wired.mjs's exit-0 receipt) whose cardId
  // echoes and whose tree equals expectedTree. Code mode binds to the gate verdict's tree
  // (assertCodeReceipts below); visual mode binds to the working tree at accept time. The tree
  // binding is what keeps the prose "WIRED runs first" ordering immaterial to soundness: a pass
  // vouches only for the exact bytes it checked, whenever it ran. `wrongTreeCause` is the
  // caller's diagnosis of a mismatched receipt (what expectedTree is and how the drift likely
  // happened), spliced between the shared refusal head and the shared re-run remedy so both
  // modes speak one refusal shape.
  /** @param {string[]} lockedIds @param {string} expectedTree @param {string} wrongTreeCause @returns {void} */
  function assertWiredReceipts(lockedIds, expectedTree, wrongTreeCause) {
    /** @type {string[]} */
    const unwired = [];
    /** @type {string[]} */
    const wrongTree = [];
    for (const id of lockedIds) {
      const path = join(STATE_DIR, WIRED_PASS_DIR, wiredPassFileName(id));
      if (!existsSync(path)) {
        unwired.push(id);
        continue;
      }
      const pass = assertJsonObject(readJSON(path), path);
      // The cardId echo guards a hand-moved/renamed receipt file: the filename encoding alone
      // could be satisfied by copying another card's pass into place.
      if (pass['cardId'] !== id || pass['tree'] !== expectedTree) wrongTree.push(id);
    }
    if (unwired.length)
      throw new Error(
        `cc-autopilot: no WIRED pass recorded for ${unwired.join(', ')}; run check-wired.mjs for ` +
          `each card first.`,
      );
    if (wrongTree.length)
      throw new Error(
        `cc-autopilot: the WIRED pass for ${wrongTree.join(', ')} was recorded against a ` +
          `different tree ${wrongTreeCause} Re-run check-wired.mjs for ` +
          `${wrongTree.join(', ')}, then accept.`,
      );
  }

  /** @param {Board} board @returns {void} */
  function assertCodeReceipts(board) {
    const lockedIds = lockedCardIds(board);
    if (!existsSync(GATE_VERDICT))
      throw new Error(
        `cc-autopilot: code mode accept requires a gate verdict receipt (${GATE_VERDICT}); ` +
          `run verify-gates.mjs for this component first.`,
      );
    const verdict = assertJsonObject(readJSON(GATE_VERDICT), GATE_VERDICT);
    const verdictIds = canonicalCardIds(/** @type {unknown[]} */ (verdict['cardIds']));
    if (!sameIdSet(verdictIds, lockedIds))
      throw new Error(
        `cc-autopilot: gate verdict receipt covers [${verdictIds.join(', ')}], not the locked ` +
          `component [${lockedIds.join(', ')}]; re-run verify-gates.mjs for this component.`,
      );
    if (verdict['pass'] !== true)
      throw new Error(
        'cc-autopilot: gate verdict receipt is red (pass is not true); revert and requeue the ' +
          'component instead of accepting it.',
      );
    // A receipt without a tree hash proves nothing about the current bytes (a hand-edited or
    // pre-tree-binding receipt); fail closed onto the same remedy as a mismatch.
    const verdictTree = verdict['tree'];
    if (typeof verdictTree !== 'string' || verdictTree === '')
      throw new Error(
        'cc-autopilot: gate verdict receipt carries no working-tree hash, so it cannot prove the ' +
          'gates ran against the current tree; re-run verify-gates.mjs for this component.',
      );
    if (verdictTree !== workingTree(REPO, STATE_DIR))
      throw new Error(
        'cc-autopilot: the working tree changed after gates passed; nothing may reach done ' +
          'unverified, so re-run verify-gates.mjs for this component (and re-run check-wired.mjs ' +
          'for any card whose files changed), then accept.',
      );
    assertWiredReceipts(
      lockedIds,
      verdictTree,
      'than the gate verdict. Likely cause: an edit landed between the per-card WIRED checks ' +
        'and the gate run, or the gate suite itself rewrites tracked files (gates must never ' +
        'mutate the tree).',
    );
  }

  const [command, rawValue, rawExtra] = process.argv.slice(2);

  // The one spelling of the cardIds argv parse the three id-taking subcommands share: absence is
  // parseJsonArg's owned refusal, and a wrong shape degrades to [] so the core's pointed
  // "must be a non-empty string array" refusal names the problem.
  /** @param {string | undefined} raw @param {string} label @returns {string[]} */
  const cardIdsArg = (raw, label) => {
    const ids = parseJsonArg(raw, label, 1);
    return Array.isArray(ids) ? ids : [];
  };

  // Every subcommand is a read-check-write against the board with no cross-process exclusion of
  // its own: two concurrent invocations could both pass the in-memory check before either writes,
  // and the second write would silently clobber the first. So the single-manager lock is held
  // across the whole span (acquired before the read, not just around the final write).
  // readBoardStrict gates the read (matching the clustering path: triage/gen-fix-batch/archive-done):
  // every subcommand keys off card ids, and a duplicate id would otherwise fail deep in
  // wave-state-core's cardsById with no "run reconcile.mjs" breadcrumb. reconcile stays the one
  // lenient repair door.
  /** @template T @param {(board: Board) => T} fn @returns {T} */
  const withLockedBoard = (fn) => withManagerLock(STATE_DIR, () => fn(readBoardStrict(BOARD)));

  if (command === 'claim') {
    // Number('') is 0, so a lenient parse would silently claim wave 0 from an empty argv;
    // require an explicit digit string.
    if (!/^\d+$/.test(rawValue ?? ''))
      throw new Error(
        `cc-autopilot: claim wave must be a non-negative integer, got ${JSON.stringify(rawValue ?? '')}.`,
      );
    const wave = Number(rawValue);
    // argv parses stay outside the lock: cardIdsArg/parseJsonArg exit the process on a missing
    // arg or bad JSON, and an exit skips the lock release.
    const cardIds = cardIdsArg(rawExtra, 'wave-state claim: cardIds');
    // Checked-out-branch gate: nothing else machine-compares the manager's actual checkout to
    // config.branch (the worker prompt's STEP 1 mention is choreography, not a stop), and a
    // fresh session plausibly lands on the default branch, where the whole wave would dispatch,
    // verify, and commit onto main or a stale branch. Claim is the single right gate: every
    // later step (dispatch, verify, accept, commit) operates on work already sitting on this
    // HEAD. symbolic-ref reads the checked-out branch even on an unborn one; its failure means
    // detached HEAD (or an unreadable one), which also refuses. An absent or blank
    // config.branch skips the check (gen-fix-batch.mjs still refuses it at bake time). It sits
    // outside the lock beside the argv parses; runGit throws a plain Error, so the lock-release
    // contract is moot either way.
    const branch = CONFIG.branch;
    if (typeof branch === 'string' && branch.trim() !== '') {
      /** @type {string} */
      let head;
      try {
        head = runGit(REPO, ['symbolic-ref', '--short', 'HEAD'], 'symbolic-ref HEAD').trim();
      } catch (error) {
        throw new Error(
          `cc-autopilot: git HEAD is detached or unreadable (${errorMessage(error)}); the wave ` +
            `runs on config.branch '${branch}'. Check out that branch, then re-claim.`,
          { cause: error },
        );
      }
      if (head !== branch)
        throw new Error(
          `cc-autopilot: git HEAD is '${head}' but config.branch is '${branch}'; the wave runs ` +
            `on config.branch. Switch (git switch ${branch}) or fix cc-autopilot.config.json, ` +
            `then re-claim.`,
        );
    }
    // StateDir-gitignore gate (the doctor's runtime twin): check-config.mjs owns the preflight
    // version and the three-verdict rationale, git-io.mjs makeIgnoreProbes the probe mechanics,
    // but nothing forces the doctor to have run, and both wedge shapes it catches fail
    // CATASTROPHICALLY LATE without it: an un-ignored state dir reads as residue at every
    // BASELINE, and a TRACKED state file (ignore rules never apply to the index) wedges every
    // CHECKPOINT with a restore remediation that would destroy the wave's own board updates. So
    // claim, the door every wave enters through, re-checks both shapes with their own diagnosis
    // BEFORE the settled-baseline dirty-tree gate below, which would otherwise answer the same
    // misconfiguration with a confusing dirty-paths list. Like the doctor, the probe asks about
    // a CHILD path (git only matches a dir-only ignore rule against a directory that exists;
    // makeIgnoreProbes documents the caller obligation), and the separator is folded to `/`
    // because the refusal quotes a .gitignore rule, where backslash is an escape character. A
    // null probe verdict, or a failed ls-files, degrades to ALLOW: the status is then unknowable
    // here, not proven wrong, and this gate must never wedge a claim the doctor would pass. It
    // sits outside the lock beside the branch gate: a read-only git fact, throwing plain Errors.
    const stateDirRel = relative(REPO, STATE_DIR).split(sep).join('/');
    const probes = makeIgnoreProbes(REPO);
    const stateDirIgnored = probes.effectiveIgnores(`${stateDirRel}/.cc-autopilot-probe`);
    probes.dispose();
    if (stateDirIgnored === false)
      throw new Error(
        `cc-autopilot: the state dir ${stateDirRel} is not gitignored; every wave's board ` +
          `churn will wedge BASELINE/CHECKPOINT and leak sprint state into history. Add ` +
          `"${stateDirRel}/" to .gitignore, then re-claim.`,
      );
    /** @type {string} */
    let trackedUnderStateDir;
    try {
      trackedUnderStateDir = runGit(
        REPO,
        ['ls-files', '-z', '--', stateDirRel],
        `ls-files ${stateDirRel}`,
      );
    } catch {
      // Unknowable here, not proven wrong (the doctor only warns on this shape): allow.
      trackedUnderStateDir = '';
    }
    if (trackedUnderStateDir !== '')
      throw new Error(
        `cc-autopilot: the state dir ${stateDirRel} has tracked files beneath it; ` +
          `git rm -r --cached ${stateDirRel}, commit, then re-claim.`,
      );
    withLockedBoard((board) => {
      // Green-baseline gate (code mode): with a pre-existing red suite every component's verdict
      // comes back red for reasons its worker never touched, and the manager bounce-reverts
      // correct work wave after wave with misleading critiques. verify-gates.mjs --baseline
      // proves the wave's BASE green once and writes the baseline-green receipt; claim requires
      // its PRESENCE only, deliberately unbound to a tree: mid-wave claims legally run on a tree
      // carrying kept work, so a tree binding would refuse them (the receipt means "this wave's
      // BASE was proven green once", not "these bytes are green"). checkpoint and reconcile
      // delete it, so every wave and every recovered crash re-earns it; accept/requeue leave it
      // standing, and claim itself never voids it (it sits outside RECEIPT_FILES for exactly
      // that reason: claim CONSUMES its guarantee). modeOrThrow, never the null-swallowing
      // resolvedMode: accept's fail-closed precedent, so an unresolvable mode refuses at claim
      // instead of silently taking the receipt-free visual path.
      if (modeOrThrow() === 'code' && !existsSync(BASELINE_GREEN))
        throw new Error(
          `cc-autopilot: code mode claim requires a green baseline receipt (${BASELINE_GREEN}); ` +
            `run verify-gates.mjs --baseline on the clean BASE tree first: a red baseline must ` +
            `be resolved before any component is claimed.`,
        );
      // The claim writes three coupled artifacts (board lock, batch file, scope snapshot). The
      // invariant is that a claim is durable ONLY with all three beside each other: a partial claim
      // (a locked board with no batch/snapshot, or a stale batch beside an unlocked board) is what
      // strands the next command or dispatches a phantom component. Enforce it as a transaction:
      // snapshot every artifact's pre-claim state, and if ANY write throws, restore ALL of them so
      // a failed claim leaves zero residue. restore*() are exact byte/absence restores (a prior
      // stale batch/snapshot is put back exactly, not guessed at), so the rollback is total.
      const SCOPE_MANIFEST = componentScopePath(STATE_DIR);
      /** @param {string} path @returns {string | null} raw prior bytes, or null if absent */
      const snapshotFile = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
      /** @param {string} path @param {string | null} prior @returns {void} */
      const restoreFile = (path, prior) => {
        if (prior === null) {
          rmSync(path, { force: true });
          return;
        }
        // writeBytesAtomic (fs-io.mjs) stages to a sibling tmp then renames, so the restore is atomic.
        writeBytesAtomic(path, prior);
      };
      const priorBatch = snapshotFile(CURRENT_BATCH);
      const priorScope = snapshotFile(SCOPE_MANIFEST);
      // Settled-baseline gate, the git-fact half (claimComponent, the pure core, owns the
      // refusal; the checkpoint idiom in reverse): one FULL-TREE `git status` (no pathspec)
      // through the shared runner. --untracked-files=all so a new file inside a new directory
      // lists per-file (never a collapsed `dir/` record); --no-renames + -z keep every record a
      // single `XY <path>` field for the same slice(3) walk checkpoint uses below. Gitignored
      // paths never appear in porcelain output, so the mandatorily-gitignored state dir
      // contributes nothing here; the explicit prefix drop (the assertComponentScope filter)
      // covers a misconfigured-but-LISTED state dir, whose operational churn must not surface as
      // a confusing baseline-dirt refusal. The comparison is tree-facing, so both sides fold
      // through normalizeLocalPath (matching assert-diff/component-scope, NOT the contention
      // key's unconditional fold): kept-only dirt (the sanctioned mid-wave state) is dropped,
      // and everything else is the residue the core refuses over.
      const kept = new Set(
        (board.cursor?.keptFiles ?? [])
          .filter((file) => typeof file === 'string')
          .map(normalizeLocalPath),
      );
      const statePath = normalizeLocalPath(relative(REPO, STATE_DIR));
      const status = runGit(
        REPO,
        ['status', '--porcelain', '--no-renames', '--untracked-files=all', '-z'],
        'status --porcelain',
      );
      /** @type {string[]} */
      const dirtyOutsideKept = [];
      for (const record of status.split('\0')) {
        if (record.length <= 3) continue;
        const path = record.slice(3);
        const key = normalizeLocalPath(path);
        if (kept.has(key) || key === statePath || key.startsWith(`${statePath}/`)) continue;
        dirtyOutsideKept.push(path);
      }
      const next = claimComponent(
        board,
        cardIds,
        wave,
        new Date().toISOString(),
        dirtyOutsideKept.sort(),
      );
      try {
        writeJSONAtomic(BOARD, next);
        writeJSONAtomic(CURRENT_BATCH, { wave, cardIds });
        const byId = new Map(next.cards.map((card) => [card.id, card]));
        const ownedFiles = cardIds.flatMap((id) => {
          const files = byId.get(id)?.files;
          return Array.isArray(files) ? files.filter((file) => typeof file === 'string') : [];
        });
        captureComponentScope({ repo: REPO, stateDir: STATE_DIR, cardIds, ownedFiles });
      } catch (error) {
        writeJSONAtomic(BOARD, board);
        restoreFile(CURRENT_BATCH, priorBatch);
        restoreFile(SCOPE_MANIFEST, priorScope);
        throw error;
      }
      // A claim starts a fresh verification lifecycle, so any leftover receipt is residue from a
      // prior wave (a crash between verify and accept; reconcile also sweeps these) and must not
      // survive into it: the receipts bind only cardIds, which are stable across a re-claim, so a
      // stale green could otherwise vouch for this component before its fresh verify ever runs.
      // Removal can only make accept refuse, never accept unverified work (fail-closed), so it
      // sits outside the rollback transaction above.
      removeReceipts();
      console.log(`✓ claimed component ${cardIds.join('+')} for wave ${wave}`);
    });
  } else if (command === 'verifying') {
    const results = parseJsonArg(rawValue, 'wave-state verifying: results', 1);
    withLockedBoard((board) => {
      const cardIds = lockedCardIds(board);
      const changed = assertComponentScope({ repo: REPO, stateDir: STATE_DIR, cardIds });
      writeJSONAtomic(BOARD, beginVerification(board, results));
      // An empty net diff is legitimate ONLY for the "already on HEAD" case (the worker found the
      // card already implemented and reported fixed without editing), so it cannot be a hard
      // refusal; but it is also exactly the shape of a no-op worker whose reported symbols
      // pre-exist in the tree (WIRED and the gate re-run both pass on pre-existing state). Surface
      // it loudly so the manager verifies the claim instead of rubber-stamping the accept.
      if (changed.length === 0)
        console.error(
          `⚠ component ${cardIds.join('+')} reported fixed with NO net tree change. That is expected only when every card was already implemented on HEAD ("already on HEAD"); the verify gates cannot distinguish that from a no-op worker whose symbols pre-exist, so confirm the cards' behavior really exists before accepting.`,
        );
      console.log(
        `✓ component moved to verifying; actual changed files: ${changed.join(', ') || '(none)'}`,
      );
    });
  } else if (command === 'accept') {
    const cardIds = cardIdsArg(rawValue, 'wave-state accept: cardIds');
    withLockedBoard((board) => {
      // modeOrThrow, NEVER the null-swallowing resolvedMode: accept is the enforcement point of
      // "nothing unverified reaches git", and keying the receipt gate off the safe accessor would
      // fail OPEN (an auto-mode project whose package.json signal degrades mid-run resolves to
      // null, `null === 'code'` is false, and the component records done under the weaker visual
      // gate: per-card WIRED receipts only, no gate verdict). An unresolvable mode at accept time
      // is therefore a refusal, not a fallback.
      if (modeOrThrow() === 'code') {
        assertCodeReceipts(board);
      } else {
        // Visual accept: the judge verdict stays the manager's (there is no machine verdict to
        // check), but the WIRED leg is receipt-gated here too, each pass bound to the exact tree
        // being accepted, so a skipped WIRED run wedges loudly instead of shipping a dead stub
        // as done with no machine trace.
        assertWiredReceipts(
          lockedCardIds(board),
          workingTree(REPO, STATE_DIR),
          'than the one this accept is recording as done. Likely cause: an edit landed after ' +
            "the card's WIRED check ran.",
        );
      }
      writeJSONAtomic(BOARD, acceptComponent(board, cardIds));
      // Receipts are single-use in BOTH modes: a consumed pass can never vouch for a later
      // component, and a visual wave's leftover wired passes never outlive their accept.
      removeReceipts();
      console.log(`✓ accepted component ${cardIds.join('+')}`);
    });
  } else if (command === 'requeue') {
    const cardIds = cardIdsArg(rawValue, 'wave-state requeue: cardIds');
    withLockedBoard((board) => {
      // Restore-then-requeue is machine-enforced, not choreography (the verifying idiom: the git
      // fact is computed HERE, requeueComponent stays pure). Requeue releases the locks, so an
      // unrestored tree would carry the bounced attempt's failed bytes into the NEXT claim's
      // scope snapshot as invisible kept work; refuse while the tree still differs from the
      // claim-time snapshot. The guard keys off the LOCKED ids, not argv (a wrong cardIds argv
      // gets requeueComponent's own pointed refusal below), and a board with no locked component
      // has nothing to witness (the pure guard refuses every such requeue anyway).
      const locked = lockedCardIds(board);
      if (locked.length) {
        const residue = changedSinceCapture({ repo: REPO, stateDir: STATE_DIR, cardIds: locked });
        if (residue.length)
          throw new Error(
            `cc-autopilot: cannot requeue: the tree still differs from the claim-time snapshot ` +
              `at: ${residue.join(', ')}. Restore the bounced component's edits ` +
              `(git restore --source=$BASE -- <files>; delete untracked strays) so the next ` +
              `gate run sees only kept work, then requeue.`,
          );
      }
      writeJSONAtomic(BOARD, requeueComponent(board, cardIds, rawExtra ?? ''));
      // The bounced attempt's receipts are void: leaving them would let a later accept of the
      // re-claimed component ride the pre-bounce green instead of a fresh verdict.
      removeReceipts();
      console.log(`✓ requeued component ${cardIds.join('+')}`);
    });
  } else if (command === 'wontfix') {
    const cardIds = cardIdsArg(rawValue, 'wave-state wontfix: cardIds');
    withLockedBoard((board) => {
      // The decline door: the one settle transition that acts on UNCLAIMED cards, so unlike
      // accept/requeue it takes no locked-component match; declineCards (the pure core) refuses
      // per-card anything settled or in flight, which is what protects the live component
      // without a global quiescence gate (a guardrail drop is legal mid-triage and mid-wave).
      // Deliberately NO receipt sweep: the receipts vouch for the locked component, which a
      // decline can never touch, so voiding them here would force a fresh verify onto an
      // untouched in-flight component.
      writeJSONAtomic(BOARD, declineCards(board, cardIds, rawExtra ?? ''));
      console.log(`✓ declined ${cardIds.join(', ')} as wontfix (reason in result.summary)`);
    });
  } else if (command === 'checkpoint') {
    // Run right after the wave commit: the kept work is durable in git, so the claim freeze and
    // any leftover verdict receipts (e.g. from a component verified but then reverted) are void.
    // "After the commit" is enforced, not assumed: the diff-verdict receipt gate below demands
    // proof the pre-commit assert-diff ran green over exactly the kept set on exactly this tree,
    // and clearKeptFiles (wave-state-core.mjs, the pure owner of its two refusals) throws while
    // locks exist and while any kept path is still dirty vs
    // HEAD. The git fact is computed HERE and passed in: `git status --porcelain` over exactly
    // the kept paths, through the shared runner (git-io.mjs runGit: cwd:REPO because the manager
    // may invoke this from anywhere, shell-free execFileSync, the cc-autopilot failure dialect).
    //  - Each pathspec takes `:(literal,icase)` magic. icase: keptFiles entries carry the
    //    DECLARED case-PRESERVED spelling (wave-state-core.mjs acceptComponent), and on a
    //    case-insensitive filesystem a declaration may still differ in case from the tree's real
    //    spelling while naming the same file, so a case-exact pathspec would silently miss the
    //    dirty file and the guard would fail open. literal: assertContentionPath rejects `*`/`?`
    //    but square brackets pass it, and `[id].tsx`-style route filenames are ubiquitous;
    //    without `literal` a bracket-bearing kept file is a live wildmatch class that also matches
    //    dirty SIBLINGS (pages/i.tsx under `pages/[id].tsx`), refusing the checkpoint over a file
    //    nobody kept.
    //  - --no-renames keeps every -z record a single `XY <path>` field (a rename record would
    //    append the origin path as a second NUL field and desync the slice(3) parse), and -z
    //    keeps paths raw (no core.quotePath escaping) with NUL separators.
    //  - The pathspecs are CHUNKED across invocations (git-io.mjs chunkArgs owns the Windows
    //    argv-cap rationale), so a wave that kept hundreds of files must not ride one unbounded
    //    argv. Zero kept files means zero git calls (a receipts-only sweep needs none).
    withLockedBoard((board) => {
      // Locks refusal FIRST (assertCheckpointUnlocked, the hoisted locks half of clearKeptFiles'
      // pair; its owner comment carries the ordering rationale): mid-wave the receipt gate below
      // is unsatisfiable (claim swept the diff-verdict receipt, and the live worker's edits keep
      // the tree hash mismatched), so letting it fire first would send the manager to an
      // assert-diff run that reads the in-flight component's edits as UNEXPECTED residue to
      // restore. Accept or requeue the live component; that is the pointed remedy.
      assertCheckpointUnlocked(board);
      const kept = (board.cursor?.keptFiles ?? []).filter((file) => typeof file === 'string');
      // Diff-verdict receipt gate (mode-invariant), refused AFTER the locks refusal above but
      // BEFORE clearKeptFiles' dirty-kept refusal: checkpoint is
      // the one door that lifts the kept-files freeze, and git itself never refuses a wave commit
      // made without the pre-commit assert-diff run, so this converts that skip from silent
      // permanent history corruption into a loud wedge before the freeze lifts and before the
      // push. assert-diff writes <stateDir>/diff-verdict.json on its exit-0 path only
      // (config-core.mjs DIFF_VERDICT_FILE, the gate-verdict pattern), stamping the expected kept
      // union and the working-tree hash the green vouched for. A commit never changes the working
      // tree, so a green pre-commit run still matches here post-commit, while any post-assert
      // edit mismatches and demands a re-run. Both sides of the kept-set comparison fold through
      // normalizeLocalPath (keptFiles carries declared case-preserved spellings, the receipt the
      // manager's argv spellings), matching assert-diff's own comparison; a malformed expected
      // list fails closed as a mismatch. Zero kept files need no receipt: the receipts-only
      // sweep stays argless. The shared rerun remediation must stay SATISFIABLE in the gate's
      // usual firing state: checkpoint runs after the wave commit, so HEAD has moved off $BASE
      // and assert-diff's own BASE==HEAD guard refuses a plain post-commit re-run; without the
      // reset-soft reopen leg the two guards would pair into a circular wedge with no documented
      // exit (each pointing at the other's refusal). `git reset --soft $BASE` moves HEAD back
      // without touching the index or worktree, so every committed byte survives the reopen and
      // the re-run is a real pre-commit green.
      if (kept.length) {
        const DIFF_VERDICT = join(STATE_DIR, DIFF_VERDICT_FILE);
        // The suggested re-run is pasteable into a POSIX shell, so the JSON arg is single-quoted
        // with embedded single quotes escaped via the '\'' idiom (assert-diff.mjs reportMissing,
        // the same suggestion class): a kept path containing a quote (a spelling
        // assertContentionPath legally admits) must not silently truncate the command.
        const shQuotedKept = `'${JSON.stringify(kept).replace(/'/g, `'\\''`)}'`;
        const rerun =
          `run \`assert-diff.mjs $BASE ${shQuotedKept}\` (exit 0), commit, then re-run ` +
          `checkpoint; if the wave commit already landed (checkpoint's normal slot), assert-diff ` +
          `refuses BASE-is-not-HEAD, so first reopen the commit with \`git reset --soft $BASE\` ` +
          `(the tree and index keep every committed byte), then the same green, commit, checkpoint`;
        if (!existsSync(DIFF_VERDICT))
          throw new Error(
            `cc-autopilot: checkpoint requires a green diff-verdict receipt for the kept set ` +
              `(${DIFF_VERDICT}); ${rerun}.`,
          );
        const verdict = assertJsonObject(readJSON(DIFF_VERDICT), DIFF_VERDICT);
        const expectedRaw = /** @type {unknown} */ (verdict['expected']);
        const expectedKeys =
          Array.isArray(expectedRaw) && expectedRaw.every((file) => typeof file === 'string')
            ? new Set(/** @type {string[]} */ (expectedRaw).map(normalizeLocalPath))
            : null;
        const keptKeys = new Set(kept.map(normalizeLocalPath));
        if (
          expectedKeys === null ||
          expectedKeys.size !== keptKeys.size ||
          ![...keptKeys].every((key) => expectedKeys.has(key))
        )
          throw new Error(
            `cc-autopilot: the diff-verdict receipt's kept set does not match cursor.keptFiles, ` +
              `so the pre-commit assert ran over a different union; ${rerun}.`,
          );
        // A receipt without a tree hash proves nothing about the committed bytes (a hand-edited
        // or pre-tree-binding receipt); fail closed onto the same re-run remedy as a mismatch.
        const verdictTree = verdict['tree'];
        if (typeof verdictTree !== 'string' || verdictTree === '')
          throw new Error(
            `cc-autopilot: the diff-verdict receipt carries no working-tree hash, so it cannot ` +
              `prove assert-diff ran against the committed tree; ${rerun}.`,
          );
        if (verdictTree !== workingTree(REPO, STATE_DIR))
          throw new Error(
            `cc-autopilot: the working tree changed after assert-diff passed, so its green no ` +
              `longer vouches for these bytes; re-run it: ${rerun}.`,
          );
      }
      /** @type {string[]} */
      const dirty = [];
      for (const chunk of chunkArgs(kept.map((file) => `:(literal,icase)${file}`))) {
        const raw = runGit(
          REPO,
          ['status', '--porcelain', '--no-renames', '-z', '--', ...chunk],
          'status --porcelain',
        );
        // Each record is `XY <path>` (two status chars, a space, the path); slice past them.
        for (const record of raw.split('\0')) if (record.length > 3) dirty.push(record.slice(3));
      }
      writeJSONAtomic(BOARD, clearKeptFiles(board, dirty.sort()));
      removeReceipts();
      // The wave boundary also retires the baseline-green receipt, named explicitly because it
      // sits deliberately outside RECEIPT_FILES (claim consumes it mid-wave, so the claim/requeue
      // sweeps must spare it): the next wave's preflight re-proves its own BASE with
      // verify-gates.mjs --baseline rather than riding this wave's green.
      rmSync(BASELINE_GREEN, { force: true });
      console.log('✓ checkpoint: cleared cursor.keptFiles and removed leftover verdict receipts.');
    });
  } else {
    throw new Error(`cc-autopilot: ${usage}`);
  }
});
