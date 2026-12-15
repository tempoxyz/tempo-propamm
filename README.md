# propAMM

Market makers use propAMM to trade their own inventory on Tempo. They choose who can trade and how to price
swaps: use an oracle with **Oracle Managed propAMM**, or post bid and ask ladders with **propAMM v2**.
There are no LP shares or public deposits.

> **Deprecated: propAMM v1 (`DirectPropAMM`).** The single-pair contract and its deployment scripts have been
> removed. For oracle pricing, [use a managed pool](contracts/README.md#migrating-from-v1), even for one pair.
> Existing deployments are unchanged. See the
> [historical source and guide](https://github.com/tempoxyz/tempo-propamm/tree/11667a9844fd72aa32a1fc8a3163e074b7721a76/contracts).

## Choose a contract

| Contract and guide | Pricing and inventory | Where to swap |
| --- | --- | --- |
| [Oracle Managed · `ManagedDirectPropAMM`](contracts/src/managed/README.md) | One oracle per pair. Pairs share inventory. An optional [fee hook](contracts/src/managed/README.md#optional-hooks-and-fees) sets the input fee rate (0% by default, 10% maximum). | Call the pool directly or, for a factory pool, use the managed Settler's `swap(pool, params)`. |
| [v2 · `Venue`](contracts/src/v2/README.md) | The maker posts a price ladder for each side of each pair. Fills consume depth until the maker refills it. | Use the v2 Settler's `swapExactIn` or `swapExactOut`. |

Each managed or v2 pair starts `Closed` (no trading). On a `Listed` pair, the taker must belong to the list
named by the swap's `sponsorId`: the owner's home list (`0`) or an enabled sponsor's list admitted on that pair.
An `Open` pair requires no listing. A pool-wide or venue-wide denial overrides both modes.

## Deployments

The managed and v2 cores are deployed on Tempo mainnet. Both are immutable.
See [Sigma Prime's reports](#security) for the scope of each review.

**Makers:** call `PoolFactory.createPool(owner, salt)` for a managed pool or `VenueFactory.createVenue(owner, salt)`
for v2. Fund the returned address, not the implementation.

**Takers:** managed pools and v2 venues use different Settlers. Before approving one, check that the pool's or venue's
`settler()` matches the address you trust for that system and network. Owners can change it. For direct pool
swaps, approve the pool instead.

### Tempo mainnet (chain ID 4217)

All contracts below have verified source. The deployer retains no role in them.

| System | Contract | Address |
| --- | --- | --- |
| v2 | VenueFactory | [0x7b71Cd1F47EB6b98fD5aF5167872ce378fc7136b](https://explore.tempo.xyz/address/0x7b71Cd1F47EB6b98fD5aF5167872ce378fc7136b) |
| v2 | Default Settler | [0xDD683c32d7379a8353b5b23E9a8159A2831F65b6](https://explore.tempo.xyz/address/0xDD683c32d7379a8353b5b23E9a8159A2831F65b6) |
| v2 | Venue implementation | [0xEc207E702C5eEC03b79fb687e82049ed60BF64F3](https://explore.tempo.xyz/address/0xEc207E702C5eEC03b79fb687e82049ed60BF64F3) |
| Managed | PoolFactory | [0x61e5C6b8B737930d07025eC88B34B307F61e162c](https://explore.tempo.xyz/address/0x61e5C6b8B737930d07025eC88B34B307F61e162c) |
| Managed | Default Settler | [0xf8Ed0Ed4D960f1F400400dA717Aba69708049595](https://explore.tempo.xyz/address/0xf8Ed0Ed4D960f1F400400dA717Aba69708049595) |
| Managed | Pool implementation | [0xa12a02d2917c4EFb4d4BFAf2fCca17c7Ab55215b](https://explore.tempo.xyz/address/0xa12a02d2917c4EFb4d4BFAf2fCca17c7Ab55215b) |
| Price adapter | USDY (Ondo wrapper), 18 decimals | [0xa1e2D13c513907aaa5e771D792D908C98E146766](https://explore.tempo.xyz/address/0xa1e2D13c513907aaa5e771D792D908C98E146766) |
| Price adapter | PRIME (HASTRAPRIME / WYLDS feed), 8 decimals | [0x64672f045089AdDC26b2FE6e3E1D2AD4DAc91A61](https://explore.tempo.xyz/address/0x64672f045089AdDC26b2FE6e3E1D2AD4DAc91A61) |

Deployment records and JSON manifests: [v2](docs/v2-deployment.md#mainnet-deployment)
([JSON](deployments/tempo-mainnet/propamm-v2.json)), [managed](docs/deployment.md#mainnet-core)
([JSON](deployments/tempo-mainnet/managed-core.json)) and [price adapters](docs/deployment.md#mainnet-price-adapters)
([JSON](deployments/tempo-mainnet/price-adapters.json)).

### Moderato testnet (chain ID 42431)

The [managed core](docs/deployment.md#moderato-core) uses the same creation code as mainnet and has verified
source ([JSON manifest](deployments/tempo-moderato/managed-core.json)). The
[v2 demo](contracts/src/v2/README.md#moderato-testnet-chain-id-42431) runs an older version than mainnet.

| System | Contract | Address |
| --- | --- | --- |
| Managed | PoolFactory | [0x703985bf541af5F8aFf20843012AA53a407Bbac3](https://explore.testnet.tempo.xyz/address/0x703985bf541af5F8aFf20843012AA53a407Bbac3) |
| Managed | Default Settler | [0x3c9D6207dA1a14D805850EE232C218b992a69afC](https://explore.testnet.tempo.xyz/address/0x3c9D6207dA1a14D805850EE232C218b992a69afC) |
| Managed | Pool implementation | [0x6eaAA9ea73E4bA235C6bB90D60190f976F4265D7](https://explore.testnet.tempo.xyz/address/0x6eaAA9ea73E4bA235C6bB90D60190f976F4265D7) |

## Guides by role

- **Makers and owners:** [create and fund a managed pool](contracts/src/managed/README.md#create-and-fund-a-pool) or
  [set up a v2 venue](contracts/src/v2/README.md#setting-up-a-venue-maker).
- **Updaters:** [post v2 quotes](contracts/src/v2/README.md#quoting-updater) with the [SDKs](#sdks).
- **Takers:** [swap on a managed pool](contracts/src/managed/README.md#for-takers) or
  [swap on a v2 venue](contracts/src/v2/README.md#swapping-taker-or-router). In one batch, approve the exact
  or maximum input, swap and clear any unused allowance. See
  [managed pool approvals](contracts/README.md#taker-approvals-and-tempo-access-keys) and
  [v2 approvals](contracts/src/v2/README.md#approvals-and-access-keys).
- **Routers:** discover pools and venues through the factories' `PoolCreated` and `VenueCreated` events. The
  [optional v2 Registry](contracts/src/v2/README.md#optional-venue-registry-not-deployed) is not deployed.
  Both Settlers treat the router as the taker and pay it, not the underlying user.
  See [managed routing](contracts/src/managed/README.md#for-routers).
- **Sponsors:** manage taker lists on [managed pairs](contracts/src/managed/README.md#for-sponsors) or
  [v2 pairs](contracts/src/v2/README.md#onboarding-users-sponsor). The
  [Tempo API](https://tempo.com/developers/docs/api/propamms) also lets you read access and prepare changes.
- **Vault integrators:** see the [Veda buffer for managed pools](docs/veda-integration.md).

## SDKs

Both SDKs support makers, owners and sponsors on **v2 venues only**. They share pricing test vectors with the
contracts. Supply your own verified factory and venue addresses. For oracle-priced pools, use the
[managed integration guide](contracts/src/managed/README.md).

| SDK | Install | Quick start |
| --- | --- | --- |
| [Rust](sdk/rust/README.md) | Add `propamm-sdk` as a [pinned Git or local path dependency](sdk/rust/README.md#install). It is not on crates.io. | [Read state, simulate and post a quote](sdk/rust/README.md#quick-start) with `Info` and `Exchange`, or [build calls offline](sdk/rust/README.md#offline-actions) with `Actions`. |
| [TypeScript](sdk/ts/README.md) | [Install with npm](sdk/ts/README.md#install): `npm install @tempoxyz/propamm-sdk viem` | [Read a snapshot, price a swap and post a quote](sdk/ts/README.md#quick-start) with viem. [Taker support](sdk/ts/README.md#takers-reads-and-quotes) covers reads and quotes, not approvals or swaps. |

## Security

Report vulnerabilities to [security@tempo.xyz](mailto:security@tempo.xyz), not in public issues.
See the [reporting policy](SECURITY.md) and [audit reports](audits/).

Audits: Sigma Prime reviewed `contracts/src/v2` at commit `459ccf7` and retested the fixes for all six findings
(low and informational) at `d74f248`, the commit the mainnet core matches. See the
[October 2026 report (v2.1)](audits/2026-10-sigma-prime-propamm-v2-v2.1.pdf).

Sigma Prime reviewed the managed pool core at commit `0569025`: `ManagedDirectPropAMM`, `PoolFactory`, `Settler`
and their four interfaces in `contracts/src/managed`. It found no vulnerabilities; its one informational item
summarizes the review. Routers, hook implementations and vault peripherals were out of scope. See the
[November 2026 report (v1.0)](audits/2026-11-sigma-prime-managed-propamm-v1.0.pdf).

Sigma Prime's [PropAMM & Earn review (v2.0, August 2026)](audits/2026-08-sigma-prime-propamm-earn-v2.0.pdf)
covered the deprecated `DirectPropAMM`, its buffer helper, `OndoUSDYPriceOracleAdapter` and
`ChainlinkPriceOracleAdapter`, along with Earn's Veda integration. All four findings are resolved. The review does not cover later changes.
[tempoxyz/contracts](https://github.com/tempoxyz/contracts/blob/main/docs/audits.md) tracks Earn's audit coverage.
The rebalance controller, the other oracle adapters and `Registry` are unaudited.

## Repository

The [Solidity contracts](contracts/src/) use Foundry. The [Rust SDK](sdk/rust/) is part of the root Cargo workspace,
and the [TypeScript SDK](sdk/ts/) is an npm project. See [Contributing](CONTRIBUTING.md) for setup and
[AGENTS.md](AGENTS.md) for build, test and release instructions.
