# Oracle Managed propAMM deployment runbook

Use [Oracle Managed propAMM](../contracts/src/managed/README.md) for new oracle-priced pools. Single-pair
`DirectPropAMM` (v1) is deprecated. See [Migrating from v1](../contracts/README.md#migrating-from-v1).
For maker-posted price ladders, see [Deploy propAMM v2](v2-deployment.md).

| Operation | Entry point |
| --- | --- |
| Create a pool with the shared Settler | [Use the factory](../contracts/src/managed/README.md#create-and-fund-a-pool) on [mainnet](#mainnet-core) or [Moderato](#moderato-core) |
| Deploy a standalone pool with direct swaps only | [`DeployManagedPool.s.sol`](#deploy-a-managed-pool) |
| Configure or verify permissions | [`ManagedPoolAccess.s.sol`](#managed-pool-access) |
| Configure a vault | [Managed-pool setup](veda-integration.md#managed-pool-setup) |
| Delegate rebalancing | [Rebalance controller](#rebalance-controller) |

## Replace an 8-decimal pool's feed

A managed pair's oracle precision is fixed at `addPair`. The pair's two directional price anchors limit
how far a new price can move from the last accepted price in each direction.

`Chainlink18To8PriceOracleAdapter` lets a pair with `pair(pairIndex).oracleDecimals == 8` read an
18-decimal Chainlink AggregatorV3 feed without replacing the pair. Deploy it with the feed address as its
single constructor argument. It returns `answer / 10^10`, rounded down, and preserves the report's `startedAt`
observation timestamp. Invalid rounds return zero or revert; the pool still enforces freshness and price guards.

This is precision normalization only, not a currency conversion. The PRIME feed at
`0x0ae20Ebc56e1944eBaa7E40E65C8b7A61d6fF490` describes itself as `HASTRAPRIME / WYLDS Exchange Rate`.
Before using it for PRIME/USDC.e, confirm its economic denomination with the feed provider and the market maker
operating the pool.
Do not infer that WYLDS equals USD from a similar numerical price. If conversion is required, this adapter alone
is insufficient. No production switch is implied by this implementation.

1. Check the network, pool, owner, pair index, token addresses, oracle, fixed decimals, freshness limit,
   access mode and both directional anchors. Verify the feed address, 18 decimals, denomination and cadence.
2. Deploy the replacement adapter separately and verify `feed()`, `decimals()` and `latestPrice()`.
3. Simulate the change on a current fork. Check both directions, outstanding credits, all dependent vaults
   and the effect of the new feed on both price anchors.
4. The owner calls `closePair(pairIndex)`, then `setOracle(pairIndex, replacementAdapter)`. A pool-wide pause
   alone does not allow the change. Keep the pair closed until the oracle, freshness and both directional
   prices are independently validated. Do not widen guards to make a failing change pass.
5. Verify `pair(pairIndex).oracle` onchain. Restore the intended mode with `setPairAccess` only if the pair
   was previously tradable. Entering `Open` requires a paused pool. Leaving `Closed` checks the price and
   anchors. Verify quotes in both directions. If validation fails, keep the pair closed while restoring the
   previous adapter and recheck it before reopening.

## Roles

- **Deployer:** pays deployment gas only; receives no pool authority.
- **Owner:** controls inventory, allowlists, oracle and price-deviation configuration, unpause, and two-step ownership transfer.
  See the [managed pool reference](../contracts/README.md#manageddirectpropamm).
  - The pool holds any number of pairs (`addPair`, owner), each `Closed` until the owner opens it, and starts paused
    with none. The constructor takes owner and factory; use `address(0)` as the factory for a standalone pool.
    The pool does not query the TIP-1022 address registry or TIP-403 policy registry.
  - Swaps take a `pairIndex` and a `sponsorId` instead of a recipient and always pay the caller: sponsor 0 is the pair's
    home list, which only the owner edits (`setMembers(pairIndex, 0, ...)`), and any other id a sponsor the owner
    registered (`addSponsor`), switched on and admitted on the pair (`setPairSponsor`). Only the sponsor's admin lists its
    users. At most 100 accounts per `setMembers` or `setDenied` call; send 50 from a Forge script.
  - Only the owner sets a pair's mode with `setPairAccess`: `Listed`, `Open` (anyone not denied may trade; entered only
    while the pool is paused) or `Closed` (nobody). Only the owner can `closePair` at any time. A pair's oracle,
    freshness and deviation limit and `resetPriceAnchor` change only while that pair is `Closed`, and reopening it
    re-checks its oracle and anchors. To recover an untraded direction without
    closing, `refreshPriceAnchor` takes the fresh price on a live pair only within the owner's expected-price bound.
  - Only the owner selects a pair's optional hook with `setPairHook(pairIndex, hook, flags)`, while the pair
    is `Closed`. No hook means zero fees and no callbacks; fee mappings and defaults belong to the hook.
  - `setDenied(accounts, true)` stops a taker from trading on every pair, whatever the lists or `Open` say. Only the owner denies
    or lifts a denial. Direct swaps check their caller; managed Settler calls check the Settler
    caller (the router when routed). Underlying-user denials require separate router-side enforcement.
  - Inventory is shared per token by every pair that uses it. The owner can `withdraw` any token while the pool is
    active, not only while paused: a withdrawal lowers capacity from the next swap but changes no price. It pays no
    TIP-1022 virtual address, as v2 `Venue`: a withdrawal to one reverts `VirtualRecipient`, registered or not, and
    the recipient itself must get the exact credit. To pay a Bridge liquidation address, withdraw to an account and
    send it from there. For the same reason a `DirectPropAMMRebalanceController` on a managed pool takes only
    liquidation addresses that are accounts: its constructor refuses a virtual one (`VirtualLiquidationAddress`).
  - There is no guardian. Only the owner can pause, close pairs, deny accounts, disable sponsors or remove admissions.
- **Sponsor admin (`ManagedDirectPropAMM`):** lists and delists its own users on the pairs its sponsor is admitted to,
  and hands its lists to a new key, which must accept. The owner can't edit its lists, only `resetSponsor`, which gives
  the sponsor a new admin and voids every earlier listing.
- **Taker:** the account calling the pool or the Settler. It pays the input and receives the output.
  A router trades as itself. There is no separate recipient or forwarded user identity.

Use separate encrypted keystores. Transfer ownership to the agreed multisig or governance account before adding
meaningful inventory.

## Preflight

1. Run `forge fmt --check` and the unit tests.
2. Run the fork suite with Foundry `v1.8.1`, the release CI pins.
3. Verify the denomination and precision of each oracle and document any assumed peg. Decide who will
   close the pair or pause the pool if the peg moves.
4. Verify the owner, tokens, oracle, factory and intended Settler independently. A standalone pool has no factory.
5. Choose the freshness and deviation limits for each pair. Document who will validate an anchor reset or refresh.
6. Simulate the deployment without `--broadcast` and inspect every constructor argument and owner call.

## Managed pools

The hook-based managed rework requires a new immutable deployment. Historical pair-wide and per-taker-fee
pools cannot be upgraded and are not evidence for this ABI. The hook-based core is deployed on Tempo mainnet
([Mainnet core](#mainnet-core)) and on Moderato testnet ([Moderato core](#moderato-core)); no pool is recorded here.

A `ManagedDirectPropAMM` is deployed paused, with its pairs `Closed`, and the deployment moves no inventory.
Tokens donated to its predicted address before deployment may already be present. It is then opened in this order: sponsors and
lists, intended inventory, each pair's mode, then `unpause()`. Both scripts run each call as its sender in Forge's simulation,
check the result, and print the target, value 0 and calldata for that sender's Safe or wallet. They read no key and
send nothing unless Forge gets `--broadcast` and the sender's own signer (`--ledger` or `--account`).
`ManagedPoolAccess` additionally requires `BROADCAST=true`; without it, even `--broadcast` only simulates the
access change and prints “Not sent.” `DeployManagedPool` does not use this environment switch.

### Mainnet core

The managed core is deployed on Tempo mainnet (chain ID 4217): one `PoolFactory`, whose constructor created the pool
implementation and the default `Settler`. See the [manifest](../deployments/tempo-mainnet/managed-core.json).

| Contract | Address |
| --- | --- |
| PoolFactory | `0x61e5C6b8B737930d07025eC88B34B307F61e162c` |
| Pool implementation | `0xa12a02d2917c4EFb4d4BFAf2fCca17c7Ab55215b` |
| Settler | `0xf8Ed0Ed4D960f1F400400dA717Aba69708049595` |

Deployment transaction: [50003213](https://explore.tempo.xyz/tx/0x32602a48d4be4075be9b8630737dd5c2c4c67e7a486069e363c22ae0bcd6e5b4), on 2026-11-20. Deployer:
`0xcC4957A13A225eA1BfC85346D48B7de2Cb2cE374`, protocol nonce 252, ending at 253. The receipt succeeded; it used
18,034,564 gas and the wallet paid 0.010821 USDC.e in fees (fee token `0x20C000000000000000000000b9537d11c60E8b50`).
The transaction is a single CREATE carrying `PoolFactory`'s creation code, the transaction
`contracts/script/managed/DeployManagedCore.s.sol` simulates; that simulation predicted all three addresses. No pool,
pair or inventory was created, and the deployer holds no role in the core.

Source: `bdeb16b6323d8955ccb87764af566687a3003f1c`, built with Foundry v1.8.1 and the pinned Solar compiler
(`0.8.30+commit.d83529b.solar.0.2.0`). Its `contracts/src/managed` sources, compiler pin and dependencies match the
audited commit `0569025`. After deployment, the runtime code of all three contracts equalled a fresh build at that
commit with only the immutables differing; `factory.implementation()` and `factory.defaultSettler()` return the
addresses above; the implementation and the Settler name the factory; the implementation has a zero owner and
cannot be initialized; and the factory reports neither as a pool.

Tempo's source verifier returned `exact_match` for all three contracts:
[PoolFactory](https://contracts.tempo.xyz/v2/verify/9812fdd5-9c45-4121-83b0-203635006d34),
[ManagedDirectPropAMM](https://contracts.tempo.xyz/v2/verify/f2488fde-e540-40cc-8232-b7fd18cc791e), and
[Settler](https://contracts.tempo.xyz/v2/verify/7aa8e66b-d7c4-4afa-91c8-d2bf1e8cb117).

A maker's pool is a clone: `PoolFactory.createPool(owner, salt)` creates it paused, with no pairs, at the address
`predictPool(creator, owner, salt)` returns. `DeployManagedPool.s.sol` below instead deploys a standalone pool
with no factory, which the shared Settler does not accept.

### Moderato core

The same core is deployed on Moderato testnet (chain ID 42431), so pools can be created and rehearsed against the
mainnet code. See the [manifest](../deployments/tempo-moderato/managed-core.json).

| Contract | Address |
| --- | --- |
| PoolFactory | `0x703985bf541af5F8aFf20843012AA53a407Bbac3` |
| Pool implementation | `0x6eaAA9ea73E4bA235C6bB90D60190f976F4265D7` |
| Settler | `0x3c9D6207dA1a14D805850EE232C218b992a69afC` |

Deployment transaction: [48047779](https://explore.moderato.tempo.xyz/tx/0xd46544dd3c29909078da6413622120e4440aa77a1917185d0ae8f4fcd9b0e8ae), on 2026-12-08. Deployer:
`0x9395cEf41C8111CE1e139e1BCF096D7f0B745989`, a single-use testnet account, protocol nonce 0, ending at 1. The receipt
succeeded; it used 18,284,564 gas and the wallet paid 0.037255 pathUSD in fees (fee token
`0x20C0000000000000000000000000000000000000`). `contracts/script/managed/DeployManagedCore.s.sol` sent it as a single
CREATE carrying `PoolFactory`'s creation code, after its simulation predicted all three addresses. No pool, pair or
inventory was created, and the deployer holds no role in the core.

Source: `e81f45226547b89b5781e4c1091dc0394bd56d41`, built with Foundry v1.8.1 and the pinned Solar compiler
(`0.8.30+commit.d83529b.solar.0.2.0`). Its `contracts/src/managed` Solidity sources are unchanged from the mainnet
core's commit, and the transaction's creation code is byte for byte the mainnet core's (the manifests share one
`creationCodeHash`). After deployment, the runtime code of all three contracts equalled a fresh build at that commit,
and the mainnet contracts' code, with only the immutables differing; `factory.implementation()` and
`factory.defaultSettler()` return the addresses above; the implementation and the Settler name the factory; the
implementation has a zero owner and cannot be initialized; and the factory reports neither as a pool.

Tempo's source verifier returned `exact_match` for all three contracts:
[PoolFactory](https://contracts.tempo.xyz/v2/verify/9436a720-4fa9-47b1-b6de-4cd4e2148c05),
[ManagedDirectPropAMM](https://contracts.tempo.xyz/v2/verify/b7ad577d-5f6e-4ca8-b438-a494f45bb988), and
[Settler](https://contracts.tempo.xyz/v2/verify/265c2ed1-8e4e-4ac6-b3c8-6aa221eeadb1).

The factory in [`managed-smoke-2026-11-03.json`](../deployments/tempo-moderato/managed-smoke-2026-11-03.json) is an
earlier smoke test of the contracts as they were before the hook-based rework, with unverified source. It is not
this core: create pools from the factory above.

### Mainnet price adapters

Two price adapters are deployed on Tempo mainnet (chain ID 4217) for a pool owner to name as a pair's oracle. Both are
immutable and ownerless, and neither left its deployer a role. See the
[manifest](../deployments/tempo-mainnet/price-adapters.json).

| Pair base | Contract | Address | Reads | Decimals |
| --- | --- | --- | --- | --- |
| USDY | `OndoUSDYPriceOracleAdapter` | `0xa1e2D13c513907aaa5e771D792D908C98E146766` | Ondo's USDY wrapper `0xb25b3266467a755328cfb8F1b349319C2B94419C` | 18 |
| PRIME | `Chainlink18To8PriceOracleAdapter` | `0x64672f045089AdDC26b2FE6e3E1D2AD4DAc91A61` | AggregatorV3 feed `0x0ae20Ebc56e1944eBaa7E40E65C8b7A61d6fF490` | 8 |

The USDY adapter reads only the wrapper's `getPriceData()` price and reports the current time, so it follows Ondo's
continuously accruing oracle and any later source Ondo puts behind the wrapper. Deployment transaction:
[50120201](https://explore.tempo.xyz/tx/0xd469204893e2c6a50bb9161bda28769e49b1d7be791b4078c24ae7b904ba48a3), on
2026-11-21, from `0xcC4957A13A225eA1BfC85346D48B7de2Cb2cE374` at protocol nonce 253; it used 789,817 gas and paid
0.000474 USDC.e in fees. Source: `b6456bd58a7a06d6eafb4164b453f9e43c0c6ad9`, built with Foundry v1.8.1 and the pinned
Solar compiler (`0.8.30+commit.d83529b.solar.0.2.0`). The deployed runtime code equals the code that commit's creation
code returned in a simulation, `wrapper()` returns the address above, and `latestPrice()` returned the wrapper's price
in a block after deployment. Tempo's source verifier returned
[`exact_match`](https://contracts.tempo.xyz/v2/verify/21145c54-b0aa-4d14-a846-ea8293f4a9cd).

The PRIME adapter reads an 18-decimal feed at 8 decimals, rounded down. The feed describes itself as
`HASTRAPRIME / WYLDS Exchange Rate`: the adapter normalizes precision only, so read
[Replace an 8-decimal pool's feed](#replace-an-8-decimal-pools-feed) before pricing a pair in another quote token.
Deployment transaction:
[47074189](https://explore.tempo.xyz/tx/0x9fe5a0c3a371ca915925230863c1e4a2e9877eab93034cf7d28b40d36fd6e3b0), on
2026-11-02, from the same deployer at protocol nonce 238. It was built with solc `0.8.30+commit.73712a01`, before this
repository moved to Solar. Tempo's source verifier reports an
[`exact_match`](https://contracts.tempo.xyz/v2/contract/4217/0x64672f045089AdDC26b2FE6e3E1D2AD4DAc91A61).

Before naming one in `addPair`, compare its `latestPrice()` with the source it reads.

### Deploy a managed pool

`contracts/script/managed/DeployManagedPool.s.sol` deploys `ManagedDirectPropAMM(OWNER_ADDRESS, address(0))` on Tempo
mainnet (4217) or Moderato (42431), then adds the pairs. The constructor takes no pairs: Tempo prices code at about
1,030 gas a byte. The local Solar-built deployment measures 14,213,358 gas; `addPair` costs 1,308,772 with two new
tokens or 814,172 with known tokens. The deployment's conservative Forge gas limit is 20,048,821, below Tempo's 30M cap
(`contracts/test/fork/managed/ManagedDirectPropAMMGas.t.sol`). When `OWNER_ADDRESS`
is the deployer, as for a test pool on Moderato, the broadcast also sends each `addPair`. Otherwise the script runs
each `addPair` as the owner in the simulation and prints it, in order, as Safe calldata for the owner to send; the
deployer never holds the owner's power, and on mainnet it may hold no pool role at all.

| Variable | Notes |
| --- | --- |
| `DEPLOYER_ADDRESS` | Sends the deployment, and the `addPair`s when it is the owner |
| `OWNER_ADDRESS` | Real account, not zero or virtual; distinct from the deployer on mainnet |
| `PAIR_BASES`, `PAIR_QUOTES`, `PAIR_ORACLES` | One comma-separated entry per pair, in pair order, 1 to 16 pairs |
| `PAIR_MAX_ORACLE_AGES`, `PAIR_MAX_PRICE_DEVIATION_BPS` | Per pair: 1 to 365 days of seconds; 0 to 100 bps |

The preflight refuses a run without `--network tempo`, where Forge runs no TIP-20 precompile and pathUSD answers no
`decimals()`. Token and oracle probes (`decimals()`, `latestPrice()`) are capped at 200,000 gas and copy only exact
32-byte or 64-byte answers. Malformed, oversized or gas-burning answers get a named `InvalidConfig` refusal. It also
refuses an oracle an earlier pair already uses (one oracle prices one base in one quote: the same tokens the other way
round would trade at the inverse price), and limits beyond the script's; a stale oracle only warns, since only opening
the pair needs a fresh price.

For each distinct pair token, preflight reads its transfer policy through the canonical TIP-403 registry. The predicted
pool must be authorized to send and receive; `OWNER_ADDRESS`, the pool's funding caller and source, must be authorized
to send. A denied direction aborts before deployment with `TokenPolicyDenied(token, account, sending)`. A separate
deployer needs no token permission for funding, and this check does not require the owner to receive. These checks are
point-in-time: recheck the actual deployed pool and intended funding source after nonce or policy changes, before
funding or opening. They do not protect against a later policy-admin change.

The pool runs its own checks (`UnsupportedDecimals` and the rest) when the simulation adds
each pair. The postconditions check the owner, the pause, every pair's fields, `Closed` mode and zero
anchors, `tokenPairCount`, no denial and unchanged configured pair-token balances at the predicted
pool address. Pre-existing donations are allowed; a passing simulation does not prove the pool is empty.
These postconditions gate the broadcast.

Copy `contracts/script/managed/config/managed-pool.env.example` to an ignored `.env.managed-pool` and fill it. Then:

```bash
set -a
source .env.managed-pool
set +a

forge test --match-contract DeployManagedPoolTest -vv
forge script contracts/script/managed/DeployManagedPool.s.sol:DeployManagedPool \
  --rpc-url "$TEMPO_RPC_URL" --network tempo \
  --sender "$DEPLOYER_ADDRESS" --tempo.fee-token PathUSD -vvvv
```

After reviewing the simulated transactions, an authorized operator adds the deployer's keystore and password-file
flags and `--broadcast`. Record the pool address and its deployment block, which the
[access script's `MODE=CHECK`](#managed-pool-access) replays from.

Pair-list positions are provisional, not reserved indexes: mined `addPair` order assigns each index.
After inclusion, read `PairAdded` events and verify each live pair's base/quote/oracle addresses before configuring it.
All pair-targeted access modes require `EXPECTED_BASE=<reviewed base>`, `EXPECTED_QUOTE=<reviewed quote>` and
`EXPECTED_ORACLE=<reviewed oracle>` in addition to `PAIR_INDEX`; a missing identity or address mismatch aborts before any call. Token addresses
are immutable and pair indexes are never reused. Same-token pairs can have different oracles; review the oracle too.
Do not derive expectations from an unreviewed index. The script rejects a tuple shared by another live pair.
For an ambiguous tuple, review the intended index and submit explicitly reviewed calldata outside this script.
The oracle can change while a pair is Closed: these are simulation-time checks, not an atomic guard on a separately
queued Safe call. Re-simulate and review live state before executing queued calldata.

Before sending the owner's `addPair` calls, confirm every pair with the token issuers and oracle operators. Pairs share
inventory per token, so a wrong or compromised oracle on one pair can sell a token another pair needs: keep tokens that
back independent risk in separate pools.

### Configure and verify managed pair hooks

1. Keep the pair `Closed`. Prefer no hook unless the deployment needs custom fee or callback policy.
   Only the owner calls `setPairHook(uint16 pairIndex, address hook, uint8 flags)`; read back `pairHook(pairIndex)`.
   No hook means zero fees and no callbacks. There is no native fee table or fee-configuration API.
2. Review hook code, policy administration and upgrade authority. `QUOTE` is a gas-bounded static/view call
   returning `feeBps`, capped by the pool at `MAX_HOOK_FEE_BPS = 1000` (10%). `BEFORE_SWAP` and `AFTER_SWAP`
   are state callbacks requiring selector acknowledgments. View calls are capped at 200,000 gas and each state
   callback at 5,000,000 gas.
   Hooks cannot take custody, call `hookTake`, decrease either pair-token balance or bypass core checks.
3. Quote and simulate both directions and order types for the authenticated taker, including gross approvals,
   fee-inclusive limits, exact token deltas and route credit. `QuoteContext` identifies pair, taker, direction,
   order type and requested amount. Quotes accept any named taker without authentication or access proof;
   only execution authenticates it. Swap callbacks also identify sponsor, customer, trade, actual caller,
   tokens and gross input/output amounts. Defaults and custom fee mappings are entirely hook policy.
4. Direct swaps use their caller as taker; Settler swaps use the Settler's immediate caller. Quote for the
   router when routed: hooks see the router, not the underlying user. The router must independently check its
   authenticated user's pool access for the swap; core execution only checks the router. Customer IDs partition
   router-owned credits but do not authenticate users.
5. Before reopening, verify hook address/flags and policy, then rehearse small swaps. Monitor hook selection
   and any hook-specific policy changes; closing the pair to replace a hook does not freeze policy inside it.

For an Earn buffer, require no hook or independently verify zero fees for the BoringVault in both directions
and reconcile Accountant NAV ([Veda guide](veda-integration.md#hook-fees-and-vault-accounting)). The helper
quotes for the vault but enforces no independent fee cap; neither pool nor hook updates Accountant NAV.
A nonzero fee consumes vault backing and requires separately reviewed accounting and liquidity policy.

### Migrate managed Settler callers

The managed Settler exposes only `swap(pool, params)`, using its immediate
caller as taker. Removing the explicit-taker draft APIs is an ABI break: regenerate caller ABIs and calldata.
Router-trust configuration and forwarded-fill APIs are absent. Direct pool swap APIs are unchanged.

A router trades as itself, supplies and receives all tokens, and needs ordinary list membership on every
`Listed` pair. `Open` admits any caller without listing, still subject to the pool's deny list. Review the
router's authenticated user handling, input collection, output delivery and upgrade authority. Require it to
check each underlying user's `takerAllowed`/`takerAccess` separately for each swap; neither pool nor Settler
implements or enforces that policy for routed swaps. Denying an underlying user does not alone block an
admitted router. External Tempo router implementation is outside this change and was outside the core audit.

Quote for the router and the exact customer ID to be used. Hooks see the router rather than the underlying
user, and credits are keyed by `(pairIndex, router, customerId)`. Review the router's customer-ID partitioning
and authorization so different users cannot spend each other's routed credits. Simulate fee-inclusive limits,
deadlines, oracle bounds, exact token deltas and route-credit isolation against the final caller ABI.

These contracts need new immutable deployments, not an upgrade to existing addresses; no production
rollout is authorized by this runbook. Rebuild and validate the reviewed caller against those deployments
before funding. propAMM v2 is unaffected.

### Managed pool access

`contracts/script/managed/ManagedPoolAccess.s.sol` prepares one access change on a `ManagedDirectPropAMM`, or checks its access
state. `CALLER` names the sender; it defaults to the owner, to the sponsor's admin for a sponsor's `LIST`, `DELIST` and
handover, and to the pending admin for `ACCEPT_SPONSOR_ADMIN`. Administrative restriction modes require the owner.

It refuses, before anything runs:

- an input that doesn't apply to the mode;
- a zero or duplicate account, or the pool in a change;
- more than 50 accounts in any mode; remeasure worst-case batches against Tempo's 30M cap at Forge's 130% gas limit
  before sending;
- a TIP-1022 virtual address in `LIST` or `DENY`. It never calls the pool, so listing it admits nobody and denying it
  blocks nobody but makes every swap read the deny list; list or deny its master. `DELIST` and `UNDENY` take one, to
  clean up;
- a zero, pool or virtual `SPONSOR_ADMIN`;
- `ACCESS=open` while the pool is active, which `setPairAccess` would refuse;
- a change that would change nothing, except a sponsor's post-reset `DELIST` or verified removed-pair cleanup:
  these may clear retained records even when effective membership or admission is already false;
- a pool that doesn't answer as a `ManagedDirectPropAMM` (bounded raw probes of its managed interface):
  a deprecated `DirectPropAMM` or a v2 `Venue` is refused.

Every pair-targeted mode requires `EXPECTED_BASE`, `EXPECTED_QUOTE` and `EXPECTED_ORACLE` alongside
`PAIR_INDEX`. Use the reviewed identities and the mined `PairAdded` index, not an unreviewed index's current values.
Live pairs retain the current identity and uniqueness checks. Only `DELIST` and `UNADMIT` may target a removed
pair, with `FROM_BLOCK` at or before its mined `PairAdded` event (the pool's deployment block is safe).
`LOG_BLOCK_RANGE` optionally bounds each query, defaulting to 100,000 blocks; it requires `FROM_BLOCK`.
Do not pass these history inputs for a live-pair change or another mode.

Removed-pair cleanup requires the selected index to have existed and its current pair record to be empty.
Through the simulation block, the script requires exactly one matching `PairAdded`, a complete `OracleUpdated`
chain beginning at zero, and one later `PairRemoved`. `EXPECTED_ORACLE` is the **last oracle before removal**, not
necessarily the initial oracle. Missing, malformed, duplicate, reordered, reorg-removed or wrong-pool logs fail
closed, as do an incomplete oracle chain, wrong reviewed identity and RPC failures. Block hashes must match
canonical RPC headers for the selected pair's identity-event blocks; unrelated activity needs no header requests.
The history is replayed once per run. Its proof stays in memory only for that call: after the simulated cleanup,
the script rechecks the empty removed-pair record and unchanged simulation block and canonical head hash.
Every new run replays history afresh. Cleanup issues three exact-topic queries per bounded block range:
`PairAdded`, `OracleUpdated` and `PairRemoved`, each also filtered to the selected pair index. Filtering happens
before response decoding, so unrelated swaps, access events and other pairs do not consume cleanup's decoding
budget. The three streams are merged by block number and log index without sorting within a stream; every returned
log must match its query and pass the metadata, strict-order, identity and canonical-hash checks. CHECK still reads
all pool events and reconstructs full access state independently.
Cleanup and CHECK reclaim temporary log and RPC-answer memory after each chunk; cleanup retains only its fixed-size
proof state, while CHECK accumulates replay state in script storage. Both scans check their gas reserve before each
query, including empty responses; `ReplayNeedsMoreGas` reports the cumulative processed-event count (identity events
only for cleanup). Smaller `LOG_BLOCK_RANGE` values bound blocks per response, not same-block event density or total
replay cost. A single dense matching response must still fit decoding and memory; the reserve cannot preempt RPC
response decoding. Raise `FOUNDRY_GAS_LIMIT` and rerun the complete scan when needed.
A different live pair with the same identity is not touched.

Use a **fresh simulation against a trusted, complete canonical RPC**; the selected simulation block must still be
canonical. Header comparisons detect inconsistencies during replay, but do not independently authenticate an
already-loaded fork after a prior reorg, omitted events, pool code or deployment provenance. These are identity
checks on a known pool implementation, not a cryptographic proof of historical state. Re-simulate before signing
or executing queued Safe calldata, especially after a reorg.

For example, set the reviewed expectations and run `MODE=DELIST PAIR_INDEX=<removed index> ACCOUNTS=0x...
FROM_BLOCK=<creation block>` (with `SPONSOR_ID` for a sponsor list), or `MODE=UNADMIT PAIR_INDEX=<removed index>
SPONSOR_ID=<id> FROM_BLOCK=<creation block>` without `ACCOUNTS`. The current owner edits the home list; the current
sponsor admin edits its list, including after a reset or handover; only the current owner unadmits.
The simulation still calls the pool's real authorization checks. These calls never grant access. Public views hide
retained records once a pair is removed, so previews say **clear retained record if any, effective access unchanged**,
not that a stored record definitely changed. Repeating the explicit cleanup is permitted; other no-op checks remain.

The script calls no precompile, so it needs no `--network tempo`:

```bash
POOL_ADDRESS=0x... MODE=... forge script contracts/script/managed/ManagedPoolAccess.s.sol:ManagedPoolAccess \
  --rpc-url "$TEMPO_RPC_URL"
```

1. **Register a fintech as a sponsor:** `MODE=ADD_SPONSOR SPONSOR_ID=<id> SPONSOR_ADMIN=<its key>`, then
   `MODE=ADMIT PAIR_INDEX=<pair> SPONSOR_ID=<id>` for each pair its customers trade. Choose the id (reuse the
   business's v2 sponsor id where it has one), confirm the admin with the fintech, and record both. Tell the fintech
   to swap with that `sponsorId`, and to have its customers approve the pool per swap, exactly, in the swap's batch:
   Tempo access-key limits don't bound a standing allowance ([managed guide](../contracts/README.md#taker-approvals-and-tempo-access-keys)).
2. **A sponsor lists its users:** its admin runs `MODE=LIST PAIR_INDEX=<pair> SPONSOR_ID=<id> ACCOUNTS=0x...,0x...`
   (at most 50) and sends the printed call. Listing needs the sponsor switched on and admitted on the pair; delisting
   (`MODE=DELIST`) needs neither enabled status nor admission. After a sponsor reset, it may also clear a retained
   old-generation listing whose effective membership is already false; the preview identifies that idempotent
   cleanup rather than claiming an access change. Removed-pair cleanup additionally needs the verified history
   described above; ordinary changes still require a live pair with reviewed identity.
3. **The home list:** the owner runs `MODE=LIST PAIR_INDEX=<pair> ACCOUNTS=...` (`SPONSOR_ID` unset, 0). Lists are per
   pair: a taker on several pairs is listed on each. An empty `SPONSOR_ID` also selects the home list; a malformed
   or out-of-range id aborts rather than falling back to it. Set `SPONSOR_ID=0` explicitly when reviewing a home-list edit.
4. **Open a pair:** `MODE=PAIR_ACCESS PAIR_INDEX=<pair> ACCESS=listed`, which re-checks the pair's oracle and anchors
   after `fund(token, amount, memo)` for its tokens, then `unpause()`. Zero directional anchors are initialized
   from the execution-time oracle price without a deviation or expected-price bound; only nonzero anchors are
   deviation-checked. The script prints both anchors and the oracle observation before and after its simulated call
   and warns before sending when an anchor is zero. Neither Safe calldata nor broadcast simulation binds the mined
   initialization price: after inclusion run `MODE=CHECK` and compare both anchors (or the transaction's
   `PriceAnchorUpdated` events) with the reviewed observation before allowing swaps. `ACCESS=open` admits everyone
   not denied and needs the pool paused.
5. **Offboard:** `MODE=DELIST` with the list's inputs. Another sponsor's list or the home list may still admit the
   account, and an `Open` pair admits it anyway: the script warns about the home list and `Open`. If it must not trade
   at all, deny it (`MODE=DENY ACCOUNTS=...`), which overrides every list and `Open` on every pair.
6. **Emergency:** set `CALLER=<owner>` for each narrowing mode: deny with `MODE=DENY ACCOUNTS=<accounts>`,
   switch a sponsor off with `MODE=DISABLE_SPONSOR SPONSOR_ID=<id>`, remove it from a pair with
   `MODE=UNADMIT SPONSOR_ID=<id> PAIR_INDEX=<pair>`, or close a pair with `MODE=CLOSE_PAIR PAIR_INDEX=<pair>`.
   Pair-targeted calls also need the reviewed `EXPECTED_BASE`, `EXPECTED_QUOTE` and `EXPECTED_ORACLE` for that live
   pair. Sending requires **all three**: `BROADCAST=true`, Forge's `--broadcast`, and the owner's signer.
   For example, with the reviewed pool, owner and account addresses set:

   ```bash
   POOL_ADDRESS="$POOL_ADDRESS" MODE=DENY CALLER="$OWNER_ADDRESS" ACCOUNTS="$DENIED_ACCOUNT" BROADCAST=true \
     forge script contracts/script/managed/ManagedPoolAccess.s.sol:ManagedPoolAccess \
       --rpc-url "$TEMPO_RPC_URL" --broadcast --account owner
   ```

   Wait for the successful mined receipt, then confirm the restriction through `denied(account)`,
   `sponsor(sponsorId)`, `pairSponsor(pairIndex,sponsorId)` or `pair(pairIndex).access`, as applicable. Neither the
   simulated applied-state check nor printed calldata proves the restriction is live. Pause the whole pool with
   `pause()` if needed. Only the owner reverses these, with `UNDENY`, `ENABLE_SPONSOR`, `ADMIT` or `PAIR_ACCESS`.
   Re-enabling restores retained current-generation listings across admitted pairs; readmission restores them on
   that pair, subject to the other access gates. The script warns before either change. Before submitting, run
   `MODE=CHECK` with `FROM_BLOCK` set to the deployment block to enumerate the retained listings, then review which
   members should regain access. Lift stale denials: while any account is denied, every swap reads the deny list.
7. **A sponsor changes keys:** its admin proposes the new key (`MODE=TRANSFER_SPONSOR_ADMIN SPONSOR_ID=<id>
   SPONSOR_ADMIN=<new key>`; `CANCEL_SPONSOR_ADMIN_TRANSFER` withdraws it), and the new key accepts
   (`MODE=ACCEPT_SPONSOR_ADMIN SPONSOR_ID=<id>`). A sponsor that lost its key gets a new admin from the owner
   (`MODE=RESET_SPONSOR SPONSOR_ID=<id> SPONSOR_ADMIN=<new key>`), which voids every listing it made: its new admin
   re-lists. Update the record either way.
8. **Monitor:** run `MODE=CHECK` with `EXPECTED_SPONSOR_IDS` and `EXPECTED_SPONSOR_ADMINS` (the recorded ids and
   admins, one per id) and `FROM_BLOCK` (the pool's deployment block; `LOG_BLOCK_RANGE` only with it). It reports the
   owner, pause, every pair's mode, oracle freshness and anchors, and each sponsor's admin.
   Safe-shaped getters and `owner()` answers are labeled self-reported and unverified: they do not prove the account's
   implementation, custody or upgrade authority. CHECK exits non-zero
   on any finding: an expected sponsor not registered, with another admin, a pending handover or switched off; a
   registered sponsor not recorded; or replayed events (sponsors, admissions, lists at each sponsor's current
   generation, denials and pairs) that disagree with the chain. Add `ACCOUNTS` to see each account's `takerAccess`
   reason on every live pair, under the home list and every sponsor. The replay runs in one simulation, about 120,000
   gas per listing event (about 800,000 with `--network tempo`, which CHECK doesn't need), so past about 8,000 listing
   events (1,300) it stops with `ReplayNeedsMoreGas` rather than check part of the history. Pair, sponsor and nested
   reporting/reconciliation loops and block-range queries (including empty ranges) also reserve gas and use that
   named refusal; expensive getters can reach the limit
   with fewer events. Run again with `FOUNDRY_GAS_LIMIT=18446744073709551615`, never treat a partial report as clean.
   Between checks, watch `MemberUpdated`,
   `SponsorAdded`, `SponsorEnabledSet`, `SponsorReset`, `SponsorAdminTransferred`, `PairSponsorSet`,
   `PairAccessUpdated`, `DenyUpdated` and `SettlerSet` on the pool. A sponsor re-enable
   restores its retained current-generation listings on every admitted pair, subject to the other access gates;
   review it even when no new `MemberUpdated` event appears. Review settler changes as custody
   and identity-authority changes, not merely routing updates.

### Auditing and replacing the managed settler

The managed access script's `CHECK` prints the immutable factory and owner-chosen settler. Set `FROM_BLOCK`
at or before deployment to replay `SettlerSet` and compare the last settler with chain state. Missing or malformed
views and mismatched or missing history are findings. For a factory clone, set `EXPECTED_FACTORY` to the
`PoolFactory` takers trust: the clone is a finding unless its `factory()` is that factory, the factory's `isPool`
proves it, and its `settler()` is the factory's `defaultSettler()` (or `EXPECTED_SETTLER`, a replacement you
reviewed). Without `EXPECTED_FACTORY` a clone's settler is unauthenticated, also a finding. A standalone pool (factory 0) always has an incomplete-provenance finding: matching runtime and events cannot
prove its constructor did not seed unlogged access state. CHECK fails closed even without a settler; standalone
configuration modes remain supported. A standalone pool given a settler or checked against `EXPECTED_FACTORY`
additionally has an unauthenticated-settlement finding. A matching history is not a security audit of the settler:
review the current contract and its upgrade authority, since a malicious settler can release unpaid inventory.

To replace a settler, use `MODE=SET_SETTLER` and exactly one nonzero address in `ACCOUNTS`. Only the owner can
apply this change; `CALLER` does not grant authority to another account. The script simulates the change, verifies the result
and prints Safe calldata by default. It refuses unrelated inputs and a replacement already selected.


## Rebalance controller

What the controller and its keeper can do is in the [managed guide](../contracts/README.md#directpropammrebalancecontroller).

### Bridge liquidation addresses

Each address is a Bridge [liquidation address](https://apidocs.bridge.xyz/platform/orchestration/liquidation_address/liquidation_address):
a permanent deposit address that Bridge uses to convert incoming tokens and send the result to a configured
destination. Configure each address to convert into the pool token it should replenish and pay the pool directly.
The returned tokens become inventory as soon as they reach the pool; they never pass through the controller or keeper.
Use ordinary accounts. Managed pools and their controllers reject TIP-1022 virtual liquidation addresses.

Use liquidation addresses, not static templates (called "payment routes" in the Bridge dashboard). Static templates
route deposits by memo, but the controller always sends a zero memo.

The contract fixes the liquidation addresses at deployment. Bridge controls their payout and refund destinations
outside the contract. Before funding, verify for each address:

- The source token and chain, and the destination token and chain.
- Both payout and refund destinations: each must return funds to the pool on its chain.
- Supported amounts and fees.

Bridge configures [crypto returns separately](https://apidocs.bridge.xyz/platform/orchestration/more/returns#returning-crypto-deposits).
Do not assume a failed conversion returns funds to the sender by default. Keep credentials that can change payout
or refund destinations off the keeper machine. A fixed onchain address offers no protection if the keeper can
change its destination through Bridge. An incorrect or compromised route can lose any inventory sent to it.

### Set up a controller

1. Deploy the pool, then deploy the controller with the pool, its tokens and their liquidation addresses.
2. Have the current pool owner call `transferOwnership(controller)`.
3. Have the controller owner call `execute` with the encoded pool call `acceptOwnership()`.
4. Through `execute`, configure each pair, set its access mode with `setPairAccess`, then unpause the pool.

To change a liquidation address, deploy a new controller. Through the old controller, call `execute` with the
encoded pool call `transferOwnership(newController)`. Then, through the new controller, call `execute` with the
encoded pool call `acceptOwnership()`.

## Emergency procedure

1. The owner can `pause()` the whole pool, `closePair(pairIndex)`, deny an account, disable a sponsor or remove
   an admission. Only the owner can restore access. Closing a pair does not stop a rebalance controller.
2. Confirm affected swaps revert. Check the oracle, both directional anchors, token balances, transfer policies,
   Settler and hook configuration, and access for the actual caller.
3. Change an oracle, risk limit or hook, or call `resetPriceAnchor(pairIndex, direction)`, only while the pair
   is `Closed`. For a live pair, `refreshPriceAnchor(pairIndex, direction, expectedPrice, toleranceBps)` requires
   a fresh price within the owner's bound. Independently verify the price before either operation.
4. If inventory must be removed, the owner can withdraw any token, paused or not. Verify the exact pool debit and
   recipient credit. A withdrawal affects every pair using that token. TIP-1022 virtual recipients are rejected.
5. Verify each affected pair before restoring access. Leaving `Closed` rechecks the oracle and anchors;
   `unpause()` does not. Restore only the intended modes, then verify both directions and the resulting access.
