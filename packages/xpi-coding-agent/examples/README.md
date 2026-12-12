# Examples

Small samples for the pi-coding-agent SDK, process integration, and extensions. The rest of the upstream example set was removed from xin-pi; the docs describe the APIs.

## CLI integration

[`rpc-client.ts`](rpc-client.ts) uses the typed `RpcClient` to run Pi in a child process, stream events, and wait for the run to settle.

Build the coding-agent package before running it from a repository checkout:

```bash
node examples/rpc-client.ts "Explain this repository"
```

## Directories

### [sdk/](sdk/)
`01-minimal.ts`: programmatic usage via `createAgentSession()`.

### [extensions/](extensions/)
`hello.ts` is the smallest extension (one custom tool). The other files are kept because tests import them.

## Documentation

- [SDK](../docs/sdk.md)
- [CLI Integration](../docs/cli-integration.md)
- [Extensions](../docs/extensions.md)
- [RPC](../docs/rpc.md)
