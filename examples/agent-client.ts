/**
 * examples/agent-client.ts — browse free, register a service, search, paid.
 *
 *   PRIVATE_KEY=0x… npm run client
 *
 * ① read the free index   ② show the dual-rail 402
 * ③ register a listing ($0.01)   ④ search for it ($0.001)
 * ⑤ prove the registry rejects a single-rail listing
 *
 * `wrapFetchWithPayment` from the official `@x402/fetch` client (x402 v2) catches
 * each 402, reads the `PAYMENT-REQUIRED` header, picks the EVM requirement out of
 * the dual-rail `accepts` array, signs an EIP-3009 authorisation for the exact
 * amount, and retries with `PAYMENT-SIGNATURE`. The payment settles only if the
 * route answers below 400. The Solana rail is shown at the bottom.
 */
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:4030";
const PRIVATE_KEY = process.env.PRIVATE_KEY as `0x${string}` | undefined;

/** A well-formed listing: both rails, as the registry requires. */
const LISTING = {
  name: `demo-weather-${Date.now().toString(36)}`,
  description:
    "Hourly forecasts from the US National Weather Service, per call. Keyless upstream, live on every request.",
  skillMdUrl: "https://weather.example.com/skill.md",
  manifestUrl: "https://weather.example.com/.well-known/x402",
  openapiUrl: "https://weather.example.com/openapi.json",
  homepage: "https://weather.example.com",
  categories: ["weather", "data", "forecast"],
  contact: "ops@weather.example.com",
  resources: [
    { resource: "GET /forecast", price: "$0.001", description: "Hourly forecast for a point" },
    { resource: "GET /alerts", price: "$0.001", description: "Active severe-weather alerts" },
  ],
  rails: [
    {
      rail: "evm",
      network: "eip155:84532", // Base Sepolia (CAIP-2; the v1 name base-sepolia also works)
      asset: "USDC",
      payTo: "0x40252CFDF8B20Ed757D61ff157719F33Ec332402",
      facilitator: "https://x402.org/facilitator",
    },
    {
      rail: "solana",
      network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", // Solana Devnet
      asset: "USDC",
      payTo: "WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW",
      facilitator: "https://x402.org/facilitator",
    },
  ],
};

async function main(): Promise<void> {
  // ---- ① the index is free ------------------------------------------------
  const index = await (await fetch(`${BASE_URL}/skills.json`)).json();
  console.log(`\n① The public index is free — ${index.count} listing(s):`);
  for (const { listing } of index.listings) {
    console.log(
      `   ${listing.name.padEnd(24)} ${listing.rails.map((r: { network: string }) => r.network).join(" + ").padEnd(56)} ${listing.origin}`,
    );
  }
  console.log(`   policy: ${index.policy}`);

  // ---- ② the dual-rail challenge -----------------------------------------
  console.log(`\n② Unpaid search → expect a dual-rail 402\n   GET ${BASE_URL}/search?q=domain`);
  const unpaid = await fetch(`${BASE_URL}/search?q=domain`);
  const header = unpaid.headers.get("PAYMENT-REQUIRED");
  for (const a of header ? decodePaymentRequiredHeader(header).accepts : []) {
    console.log(`   accepts: ${a.network.padEnd(42)} ${a.amount} atomic units USDC → ${a.payTo}`);
  }

  if (!PRIVATE_KEY) {
    console.log(
      "\nSet PRIVATE_KEY to a funded Base Sepolia wallet to register and search." +
        "\nTestnet USDC faucet: https://faucet.circle.com\n",
    );
    return;
  }

  const account = privateKeyToAccount(PRIVATE_KEY);
  // "eip155:*" covers Base and Base Sepolia: the server's 402 says which one.
  const client = new x402Client().register("eip155:*", new ExactEvmScheme(account));
  const pay = wrapFetchWithPayment(fetch, client);

  // ---- ③ register — $0.01 -------------------------------------------------
  console.log(`\n③ Registering "${LISTING.name}" from ${account.address} — $0.01`);
  const registered = await pay(`${BASE_URL}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(LISTING),
  });
  const record = await registered.json();
  if (!registered.ok) throw new Error(`register failed: ${registered.status} ${JSON.stringify(record)}`);

  console.log("\n   the artifact — a signed listing:");
  console.log(JSON.stringify(record.listing, null, 2));
  console.log(`   signature: ${record.signature}`);
  console.log(`   updateKey: ${record.updateKey}   ← returned once, stored only as a hash`);

  const r1 = registered.headers.get("PAYMENT-RESPONSE");
  if (r1) console.log("   PAYMENT-RESPONSE:", decodePaymentResponseHeader(r1));

  // Anyone can check the signature for free.
  const check = await fetch(`${BASE_URL}/check-signature`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ payload: record.listing, signature: record.signature }),
  });
  console.log(`   signature valid: ${(await check.json()).valid}`);

  // ---- ④ search — $0.001 --------------------------------------------------
  console.log(`\n④ Searching for "weather" — $0.001`);
  const found = await pay(`${BASE_URL}/search?q=weather&rail=solana`);
  const results = await found.json();
  console.log(`   ${results.count} result(s), filtered to listings accepting the Solana rail:`);
  for (const r of results.results) {
    console.log(`\n   ${r.name}  (score ${r.score}, matched ${r.matched.join(", ")})`);
    console.log(`   ${r.description}`);
    console.log(`   skill.md: ${r.skillMdUrl}`);
    console.log(`   rails: ${r.rails.map((x: { network: string }) => x.network).join(" + ")}`);
    for (const route of r.resources) console.log(`     ${route.resource.padEnd(28)} ${route.price}`);
  }
  console.log(
    "\n   Fetch skillMdUrl next and you have everything needed to call and pay that service.",
  );

  // ---- ⑤ the rule, demonstrated ------------------------------------------
  console.log(`\n⑤ Trying to register an EVM-only listing — expect 422`);
  const singleRail = await pay(`${BASE_URL}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ...LISTING,
      name: `${LISTING.name}-evm-only`,
      rails: [LISTING.rails[0]],
    }),
  });
  const rejection = await singleRail.json();
  console.log(`   HTTP ${singleRail.status}  ${rejection.error}`);
  console.log(`   ${rejection.message}`);
  console.log(
    `   PAYMENT-RESPONSE: ${singleRail.headers.get("PAYMENT-RESPONSE") ?? "none"}` +
      "\n   The 422 settled nothing: you pay only for a registration that went through.",
  );
}

main().catch((err) => {
  console.error("\nfailed:", err instanceof Error ? err.message : err);
  process.exit(1);
});

/* ---------------------------------------------------------------------------
 * Paying on the SOLANA rail instead
 * ---------------------------------------------------------------------------
 * The same 402 carries a Solana entry (Solana Devnet next to Base Sepolia,
 * Solana mainnet next to Base). Register the official SVM scheme next to (or
 * instead of) the EVM one; the client picks whichever rail it has a signer for.
 * The facilitator's fee payer (`extra.feePayer`) covers the SOL network fee, so
 * the buyer spends USDC only.
 *
 *   import { ExactSvmScheme } from "@x402/svm/exact/client";
 *   import { createKeyPairSignerFromBytes } from "@solana/kit";
 *   import { base58 } from "@scure/base";
 *
 *   const signer = await createKeyPairSignerFromBytes(base58.decode(process.env.SOLANA_PRIVATE_KEY!));
 *   const client = new x402Client().register("solana:*", new ExactSvmScheme(signer));
 *   const pay = wrapFetchWithPayment(fetch, client);
 *
 * The browser demo at /index.html does exactly this, driven by the drop-in modal —
 * it reads both rails out of the 402 and lets a human pick Phantom or an EVM wallet.
 *
 * ---------------------------------------------------------------------------
 * The raw dual-rail 402, for reference
 * ---------------------------------------------------------------------------
 *   $ curl -s 'localhost:4030/search?q=domain' | jq '.accepts[] | {network, payTo, amount}'
 *   { "network": "eip155:84532", "payTo": "0x40252CFDF8B20Ed757D61ff157719F33Ec332402", "amount": "1000" }
 *   { "network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "payTo": "WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW", "amount": "1000" }
 */
