# xpi-web

The fetch side of xpi's web tools: page fetch and extraction (defuddle, readability, linkedom, turndown), local PDF
text (unpdf), a Jina Reader fallback, GitHub repositories, issues and pull requests through `git` and `gh`, the claim
check (`checkClaim`), the private-network guard, and the result store with paging.

It is a hard fork of [pi-web-access](https://github.com/nicobailon/pi-web-access) (nicobailon, MIT) at commit
`4427fb204` (2026-11-26). Upstream is read and ported from by hand, never merged; its `LICENSE` is kept in this
directory.

The package reads no settings file, no environment variable for configuration and no home directory. Everything it
needs arrives in a `WebConfig` object (`src/config.ts`) built by `builtin:web` in the coding agent. It does not import
the coding agent.
