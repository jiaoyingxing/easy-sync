# Contributing to EasySync

EasySync is a personal project maintained by one person. Issues and pull requests are handled on a best-effort basis. Opening one does not guarantee a response, review, or merge, and the maintainer may decline or close a change that does not fit the project.

Small, focused bug fixes with a clear reproduction are the most useful contributions. Search existing issues first to avoid duplicates. Do not start feature work, broad refactors, or other large changes unless the maintainer has explicitly asked for that work in an issue. If you are unsure whether a change is in scope, open an issue first and wait for an answer; do not open a pull request for feature requests or support questions.

By submitting a contribution, you agree that it may be used, modified, and distributed under the repository's [MIT License](LICENSE).

## Scope of a pull request

- Fix one concrete bug, or one tightly related problem, per pull request, and target the `main` branch from its current contents.
- Do not mix unrelated cleanup, formatting, renames, comment edits, or dependency updates into a bug fix.
- Do not add features, settings, or new behavior, and do not redesign existing behavior as part of a fix.
- If a proper fix would require changing a public API or file format, adding a dependency or module, or restructuring several areas, stop and open an issue with the problem and why a smaller fix is not enough. Do not implement it first.
- Keep the change small. Reuse existing code where it fits instead of adding helpers, wrappers, or files.

## Work only from this repository

- Use the files in this repository as the only specification. Do not rely on design notes, plans, conversation history, or conventions that are not present here.
- Preserve existing exported names and signatures, file layout, persisted formats, defaults, and user-visible behavior outside the bug being fixed.
- Do not include design documents, decision records, roadmaps, or speculative proposals in an issue or pull request. Code comments may explain non-obvious constraints in the changed code; update a comment only when the code it describes changes.
- Do not include secrets, tokens, cookies, private keys, personal vault paths or contents, or unredacted diagnostic logs. Use synthetic fixtures. Do not test against real accounts or services that you do not own. If you believe you found a security vulnerability, do not put exploit details or credentials in a public issue or pull request; ask the maintainer for a private channel first.

## Do not change release or project plumbing

Do not change the following as part of a code contribution unless the maintainer explicitly asked for that specific change:

- version numbers, `manifest.json`, `versions.json`, or the version in `package.json` and `package-lock.json`;
- dependencies or package-manager configuration;
- `LICENSE`, `THIRD_PARTY_NOTICES.md`, `README.md`, `README-en.md`, or contribution and repository policy files;
- `.github`, build or release scripts, lint/type-check/test configuration, or git hooks;
- generated output, including `main.js`, `dist/`, `node_modules/`, source maps, screenshots, or temporary files.

`npm run build` creates `main.js` locally for verification. It is generated and ignored; do not commit it or attach it to a pull request.

## Tests and checks

Add or update a focused automated test for every behavior change. The test should fail on the old behavior and pass with the fix, and should assert observable behavior rather than implementation details. Do not delete, skip, or weaken existing tests, suppress errors, or change thresholds and configuration to get a passing result.

Use Node.js 22. CI runs on Windows. From the repository root, run:

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run check:meta
npm run build
```

To iterate quickly, run a single test file first with `npm test -- tests/<file>.test.ts`, then run the full commands before submitting. `npm run check` is not supported in the public repository because some scripts it calls are not included. Do not add missing scripts or rewrite the project plumbing to make that command run.

Before opening a pull request, inspect `git diff` and `git status`. Only the intended source and test changes should remain.

## Using an AI coding agent

If you are an AI agent, follow this document literally. Do not broaden the task, edit tests merely to match your implementation, claim checks you did not run, or treat a proposed design as approved. Stop and report what is missing when the repository does not provide enough information for a safe, minimal fix. If you use an AI coding agent, you remain responsible for reviewing, understanding, and testing every submitted change; an agent's output is not evidence that a check passed or that a change was approved.

## Pull request description

Keep the description short and factual:

- link the existing issue or give a minimal reproduction: steps, expected result, and actual result;
- state what changed and why the fix is limited to that problem;
- list the commands you ran and their outcomes, and explicitly mention anything you could not run;
- note any remaining limitation of the fix.

The maintainer may request changes, edit or rewrite the patch, or close it without merging. Do not repeatedly ping the thread or open duplicate pull requests for the same change.
