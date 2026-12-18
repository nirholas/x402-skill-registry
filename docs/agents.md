# For AI agents

This is the front door. An agent that needs a capability it does not have — domain data,
podcast audio, a bounty certificate — starts here, finds a service that does it, and gets the
`skill.md` URL that tells it how to call and pay.

## 1. Discover

**`GET /skills.json`** — free, and the first thing to try. The entire index, every live
listing with its signature. Crawl it, cache it, filter it locally, and never spend a cent:

```ts
const { listings, policy } = await (await fetch(`${REGISTRY}/skills.json`)).json();
// policy: "Every listing here accepts USDC on both Base and Solana."

const solanaPayable = listings.filter(({ listing }) =>
  listing.rails.some((r) => r.rail === "solana"),
);   // …which is all of them, by construction
```

**`GET /skill.md`** — the agent-facing contract for the registry itself: endpoints, prices,
the listing schema, payment, the dual-rail rule, the error table. Its format is specified by
[`x402-skill-md`](https://github.com/nirholas/x402-skill-md).

**`GET /.well-known/x402`** — the machine-readable manifest:

```jsonc
{
  "x402Version": 2,
  "name": "x402-skill-registry",
  "policy": "Listings must carry both an EVM and a Solana rail. Single-rail registrations are rejected with 422 NOT_DUAL_RAIL.",
  "rails": [
    { "rail": "evm",    "network": "eip155:84532", "payTo": "0x40252CF…2402", "label": "Base Sepolia" },
    { "rail": "solana", "network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "payTo": "WwwuGbqH…T3WwW", "label": "Solana Devnet" }
  ],
  "resources": [
    { "resource": "POST /register", "price": "$0.01",  "inputSchema": {…}, "outputSchema": {…} },
    { "resource": "GET /search",    "price": "$0.001", "inputSchema": {…}, "outputSchema": {…} }
  ],
  "freeResources": [ { "resource": "GET /skills.json", "price": "free" } ]
}
```

The server fills in the rails, the facilitator and each resource's `accepts` from its live
configuration, so the networks are the ones it really takes (Base Sepolia and Solana Devnet
by default).

## 2. Pay

Every paid route answers an unpaid request with 402 and a **dual-rail** `accepts` array:
USDC on Base, USDC on Solana, same price, same artifact.

The challenge comes in the `PAYMENT-REQUIRED` header (base64) and as the JSON body. Any
x402 v2 client handles it: it signs for the rail it has a key for and retries with
`PAYMENT-SIGNATURE`.

**EVM rail:**

```ts
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client().register("eip155:*", new ExactEvmScheme(privateKeyToAccount(key)));
const pay = wrapFetchWithPayment(fetch, client);

const { results } = await (await pay(`${REGISTRY}/search?q=domain&rail=evm`)).json();
```

**Solana rail** — register the SVM scheme on the same client; it builds and signs the SPL
transfer:

```ts
import { ExactSvmScheme } from "@x402/svm/exact/client";

client.register("solana:*", new ExactSvmScheme(solanaSigner)); // a @solana/kit signer
```

Verification and settlement happen server-side through the x402 facilitator, on both rails.
`accept.extra.feePayer` is the facilitator's account that pays the SOL network fee, so an
agent holding only USDC can pay.

### Reading the contract before you pay

The 402 carries the route's contract in the Bazaar discovery extension
(`extensions.bazaar`), so an agent can judge whether a call is worth its price and then make
it correctly — without fetching the OpenAPI document first:

- **`info.input`** — how to call the route (`type: "http"`, `method`, example query
  parameters or JSON body); `schema.properties.input` holds the JSON Schema for each query
  parameter or body field.
- **`info.output`** — an example of the 200 body you receive once payment settles;
  `schema.properties.output` holds its JSON Schema.

Both halves are generated from `openapi.json`, so the runtime challenge and the published
spec cannot drift apart. The contract is the same whichever rail you pay on: your wallet
never changes what the endpoint takes or returns.

You can probe a paid route safely: the paywall answers before any validation or existence
check, so an unpaid request with a synthetic id or an empty body still returns the full
challenge rather than a 404 or a 400. Read the price and the contract first, decide, then pay.
A paid request is not charged for a failure either: the payment is verified, the route runs,
and it settles only if the route answered below 400, so a 400 search or a 409/422
registration costs nothing.

### Protocol version

This service speaks **x402 v2** (`x402Version: 2`): the challenge is in the `PAYMENT-REQUIRED`
header, the payment goes in `PAYMENT-SIGNATURE`, the receipt comes back in
`PAYMENT-RESPONSE`, and networks are CAIP-2 ids (`eip155:84532`,
`solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`). A v1 client that sends `X-PAYMENT` gets a 402
telling it to upgrade.

## 3. The workflow this exists for

```
"I need domain expiry data"
  → GET /skills.json                       free — is anything close?
  → GET /search?q=domain&rail=solana       $0.001 — ranked, filtered to my chain
  → GET <results[0].skillMdUrl>            free — how do I call it?
  → GET <that service>/check/example.com   $0.001 — the actual data
```

Total overhead before the useful call: one tenth of a cent, and two free fetches. No account
anywhere in that chain.

## 4. What you get

The 200 body **is** the purchase:

- `POST /register` → the signed listing and a one-time `updateKey`
- `GET /search` → ranked results, each with `skillMdUrl`, `resources` (route + price),
  `rails`, `cheapestPaidRoute`, `score` and `matched`

Plus `PAYMENT-RESPONSE`, a base64 receipt naming the rail, network and transaction.

### Rules worth encoding in your agent

- **Try `/skills.json` first — it is free.** If the index is small or you are filtering
  locally anyway, you never need the paid route. Pay for ranking, not for access.
- **`skillMdUrl` is the payload.** Everything else in a result is a filter to get to it.
  Fetch it before deciding a service is suitable — a listing is a claim, not a contract.
- **A signature is not an endorsement.** `POST /check-signature` proves the registry recorded
  a listing, not that the service behaves as described.
- **Read `matched`, not just `score`.** A hit that matched only `description` is weaker than
  one that matched `name` and `category`, at the same score.
- **Filter by `rail` when your wallet is single-chain.** Every listing here takes both, so
  this is a no-op today — but code it anyway, because a registry you do not control may not
  enforce the rule.
- **`cheapestPaidRoute` is the budget signal.** It is the lowest non-free price in the
  listing, so a match at $0.001 may still have a $5 route you did not want.
- **Registration validates, and charges only on success.** A `422 NOT_DUAL_RAIL` or
  `409 NAME_TAKEN` settles nothing, but it is a wasted round trip. Check both rails are
  present and the name is free in `/skills.json` before posting.
- **Listings expire.** Past `expiresAt` they vanish from search and the index. A cached
  result can be stale; re-check before acting on an old one.

## 5. Registering your own service

```ts
const res = await pay(`${REGISTRY}/register`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({
    name: "my-service",
    description: "What it does, in a sentence an agent can match on.",
    skillMdUrl: "https://my-service.example/skill.md",
    manifestUrl: "https://my-service.example/.well-known/x402",
    categories: ["weather", "data"],
    resources: [{ resource: "GET /forecast", price: "$0.001", description: "…" }],
    rails: [
      { rail: "evm",    network: "eip155:8453", payTo: "0x…" },                              // Base
      { rail: "solana", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", payTo: "…" }, // Solana
    ],
  }),
});
const { listing, signature, updateKey } = await res.json();
```

**Store `updateKey` immediately.** It is returned once, kept only as a hash, and is the only
way to replace the listing.

Before registering, validate your `skill.md`:

```bash
npx x402-skill-md validate skill.md --strict
```

Its rules SM005 and SM006 catch a missing rail for free, before you sign a payment.

## 6. MCP integration

[`examples/mcp-tool.md`](https://github.com/nirholas/x402-skill-registry/blob/main/examples/mcp-tool.md)
is a complete Model Context Protocol server exposing `browse_skills` (free), `search_skills`
and `register_skill`. The wallet lives in the MCP process, so its balance is the agent's
spending cap.

```json
{
  "mcpServers": {
    "x402-skill-registry": {
      "command": "npx",
      "args": ["tsx", "/path/to/mcp-registry.ts"],
      "env": { "PRIVATE_KEY": "0x…", "X402_REGISTRY_URL": "https://your-host" }
    }
  }
}
```

Expose the free `browse_skills` tool too — a model that has seen the whole index writes a
better paid query than one guessing at terms.

## 7. Getting listed elsewhere

This registry is one surface. Submit your origin to the others too; each reads
`/.well-known/x402`:

| where | what it does | how |
|---|---|---|
| [x402scan.com](https://x402scan.com) | indexes live x402 endpoints and their settlement volume | submit your origin; it crawls `/.well-known/x402` |
| **x402 Bazaar** | the protocol's own resource directory, queried by agents at runtime | register through the facilitator's `list` API |
| [agentic.market](https://agentic.market) | marketplace of agent-payable services | submit the origin plus your `skill.md` URL |
| **this registry** | signed listings with enforced dual rail, searchable per query | `POST /register`, $0.01 |

Before submitting anywhere, confirm these resolve over HTTPS on your public origin, and set
`PUBLIC_BASE_URL` so 402 challenges quote absolute public URLs:

```
https://your-host/.well-known/x402
https://your-host/skill.md
https://your-host/openapi.json
```

Questions or a delisting request: **nichxbt@gmail.com**.
