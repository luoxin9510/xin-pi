# Memory arm after spec 04 (2026-11-30)

`full.json` ($3.63): `npm run eval:memory`, the full suite on both Haikus, built from `7dee056a9`. The JSON's `gitSha` says `9cc4a2898` because the harness reads the checkout's HEAD when it writes results, and review fixes were committed while it ran (the `dist` it ran was still the `7dee056a9` build).
`rerun-L1.json` ($1.39): L1 and L1-zh, both models, 4 runs each, after #191 was merged.
`rerun-R3.json` ($0.23): R3 (suspect memory verified first), 6 runs per model, after decision 53.

Results:

- `full.json` meets every gate of decision 36 except one: a restart break on haiku-5-5. It was traced to a core bug,
  not to memory: `prepareArguments` of the `edit` tool changed the tool call in the transcript, so the request after a
  resume differed from the live one. Fixed in #191.
- `rerun-L1.json`: 16/16 resumes kept the prefix (L1 and L1-zh, both models, 4 runs each).
- `rerun-R3.json`: memory arm haiku-5-5 6/6, haiku-4-5 6/6 (haiku-4-5 was 0/3 before decision 53); the `none` arm: haiku-5-5 6/6, haiku-4-5 4/6.
