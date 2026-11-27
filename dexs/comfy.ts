import { FetchOptions, SimpleAdapter } from "../adapters/types";
import { CHAIN } from "../helpers/chains";
import { getDefaultDexTokensBlacklisted } from "../helpers/lists";
import { METRIC } from "../helpers/metrics";
import { isCoreAsset } from "../helpers/prices";

// Production Infinity manager: https://chainscan.0g.ai/address/0xaabd31f24914b48daea998e69683225e289d08b0
const deployment = {
  manager: "0xaabd31f24914b48daea998e69683225e289d08b0",
  // Production launch hook. https://chainscan.0g.ai/address/0x809acd73ac30b4e2d2dfd7d35b1fda850dcd4334
  hook: "0x809acd73ac30b4e2d2dfd7d35b1fda850dcd4334",
  // Launch fee splitter. https://chainscan.0g.ai/address/0x500acfbb2199d35ab1aa87736665d76c56bf633e
  splitter: "0x500acfbb2199d35ab1aa87736665d76c56bf633e",
  // Manager creation. https://chainscan.0g.ai/tx/0xc8108c1b02fedd0ac718533ce80b0f7979d0f1dc996c61b90c992eb5c4cc6d74
  managerStartBlock: 45552804,
  // Splitter creation. https://chainscan.0g.ai/tx/0x61ed07ba7b09b683bdec439e088f54b4109bf115ae631331d25cde644ac3842f
  splitterStartBlock: 45552817,
  quoteCurrencies: [
    // Native 0G uses CurrencyLibrary.NATIVE. https://github.com/pancakeswap/infinity-core/blob/d0e879334da8ea789a895d864dbe34259ea9fb65/src/types/Currency.sol
    "0x0000000000000000000000000000000000000000",
    // USDC.e. https://chainscan.0g.ai/address/0x1f3aa82227281ca364bfb3d253b0f1af1da6473e
    "0x1f3aa82227281ca364bfb3d253b0f1af1da6473e",
    // W0G. https://chainscan.0g.ai/address/0x1cd0690ff9a693f5ef2dd976660a8dafc81a109c
    "0x1cd0690ff9a693f5ef2dd976660a8dafc81a109c",
  ],
};

const events = {
  initialize: "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, address hooks, uint24 fee, bytes32 parameters, uint160 sqrtPriceX96, int24 tick)",
  swap: "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee, uint16 protocolFee)",
  configured: "event PoolConfigured(bytes32 indexed poolId, uint16 protocolBps, uint16 creatorBps)",
  charge: "event ChargeTaken(bytes32 indexed poolId, address indexed router, bool isBuy, uint256 quoteAmount, uint256 baseFee, uint256 openingFee, uint256 creatorTax, address currency)",
};

type Pool = { currency0: string; currency1: string; hooks: string; volumeCurrency: string; excluded: boolean };
type Swap = { id: string; amount0: bigint; amount1: bigint; fee: bigint; protocolFee: bigint };
type Charge = { poolId: string; currency: string; isBuy: boolean; baseFee: bigint; openingFee: bigint; creatorTax: bigint };

const fetch = async (options: FetchOptions) => {
  const dailyVolume = options.createBalances();
  const dailyFees = options.createBalances();
  const dailyRevenue = options.createBalances();
  const dailySupplySideRevenue = options.createBalances();
  const toBlock = await options.getToBlock();
  // A failed block lookup resolves to null. Throw so the window is retried instead of stored as zero.
  if (!Number.isInteger(toBlock)) throw new Error("Comfy: window-end block unresolved");
  const blacklist = new Set(getDefaultDexTokensBlacklisted(options.chain));
  const pools = new Map<string, Pool>();
  const protocolShares = new Map<string, bigint>();

  if (toBlock >= deployment.managerStartBlock) {
    const initialized = await options.getLogs({
      target: deployment.manager, fromBlock: deployment.managerStartBlock, toBlock,
      eventAbi: events.initialize, cacheInCloud: true,
    });
    for (const log of initialized) {
      const currency0 = log.currency0.toLowerCase();
      const currency1 = log.currency1.toLowerCase();
      const volumeCurrency = deployment.quoteCurrencies.find(currency => currency === currency0 || currency === currency1)
        ?? (isCoreAsset(options.chain, currency0) ? currency0 : currency1);
      pools.set(log.id.toLowerCase(), {
        currency0, currency1, volumeCurrency, hooks: log.hooks.toLowerCase(),
        excluded: blacklist.has(currency0) || blacklist.has(currency1),
      });
    }
    if (toBlock >= deployment.splitterStartBlock) {
      const configured = await options.getLogs({
        target: deployment.splitter, fromBlock: deployment.splitterStartBlock, toBlock,
        eventAbi: events.configured, cacheInCloud: true,
      });
      for (const log of configured) protocolShares.set(log.poolId.toLowerCase(), BigInt(log.protocolBps));
    }

    const getPool = (id: string) => {
      const pool = pools.get(id.toLowerCase());
      if (!pool) throw new Error(`Comfy pool ${id} is missing its Initialize event`);
      return pool;
    };
    const swaps: Swap[] = await options.getLogs({ target: deployment.manager, eventAbi: events.swap });
    for (const swap of swaps) {
      const pool = getPool(swap.id);
      if (pool.excluded) continue;
      const quote = BigInt(pool.volumeCurrency === pool.currency0 ? swap.amount0 : swap.amount1);
      const volume = quote < 0n ? -quote : quote;
      dailyVolume.add(pool.volumeCurrency, volume);
      // Swap reports rates, not the exact fee rounded at each crossed tick. Protocol fees are included in fee.
      // Rates use millionths. https://github.com/pancakeswap/infinity-core/blob/d0e879334da8ea789a895d864dbe34259ea9fb65/src/libraries/ProtocolFeeLibrary.sol
      // Fees are booked on the quote side of the swap, the side that has a price.
      const fees = volume * BigInt(swap.fee) / 1_000_000n;
      const protocolFees = volume * BigInt(swap.protocolFee) / 1_000_000n;
      dailyFees.add(pool.volumeCurrency, fees, METRIC.SWAP_FEES);
      dailyRevenue.add(pool.volumeCurrency, protocolFees, "Swap Fees To Protocol");
      dailySupplySideRevenue.add(pool.volumeCurrency, fees - protocolFees, "Swap Fees To Liquidity Providers");
    }

    const charges: Charge[] = await options.getLogs({ target: deployment.hook, eventAbi: events.charge });
    for (const charge of charges) {
      const pool = getPool(charge.poolId);
      if (pool.excluded) continue;
      const currency = charge.currency.toLowerCase();
      if (pool.hooks !== deployment.hook || (currency !== pool.currency0 && currency !== pool.currency1))
        throw new Error(`Comfy charge does not match pool ${charge.poolId}`);
      const protocolBps = protocolShares.get(charge.poolId.toLowerCase());
      if (protocolBps === undefined) throw new Error(`Comfy pool ${charge.poolId} is missing its PoolConfigured event`);
      const baseFee = BigInt(charge.baseFee);
      const openingFee = BigInt(charge.openingFee);
      const creatorTax = BigInt(charge.creatorTax);
      const tradeFees = baseFee + openingFee;
      // The splitter rounds aggregated pending fees at sweep time. This estimates entitlement on each trade date.
      // PoolConfigured.protocolBps uses basis points, where 10,000 is 100%. Creator tax never enters the protocol share.
      const protocolFees = tradeFees * protocolBps / 10_000n;
      dailyFees.add(currency, tradeFees, "Launch Trade Fees");
      dailyFees.add(currency, creatorTax, "Creator Tax");
      dailyRevenue.add(currency, protocolFees, "Launch Trade Fees To Protocol");
      dailySupplySideRevenue.add(currency, tradeFees - protocolFees, "Launch Trade Fees To Creators");
      dailySupplySideRevenue.add(currency, creatorTax, "Creator Tax To Creators");
      // The pool's quote input on a buy excludes the hook charge. Its quote output on a sell already includes it.
      if (charge.isBuy && currency === pool.volumeCurrency) dailyVolume.add(currency, tradeFees + creatorTax);
    }
  }

  return { dailyVolume, dailyFees, dailyRevenue, dailyProtocolRevenue: dailyRevenue.clone(), dailySupplySideRevenue };
};

const treasuryMethodology = {
  "Swap Fees To Protocol": "The protocol fee part of pool swap fees, which goes to Comfy.",
  "Launch Trade Fees To Protocol": "Comfy's share of launch trade fees under each pool's on-chain split, counted on the day of each trade.",
};

const adapter: SimpleAdapter = {
  version: 2,
  pullHourly: true,
  chains: [CHAIN.OG],
  start: "2026-09-28",
  fetch,
  methodology: {
    Volume: "Quote-currency side of every swap in Comfy pools, counted before trading fees are taken.",
    Fees: "Fees traders pay on Comfy: the swap fee of every pool, plus the launch trade fee and any creator tax on trades of tokens launched on Comfy. Token creation fees are not included.",
    Revenue: "Comfy's share of the fees traders pay: the protocol fee on pool swaps and Comfy's share of launch trade fees under each pool's on-chain split. Creator tax is not included.",
    ProtocolRevenue: "The part of trading fees kept by Comfy's treasury: the protocol fee on pool swaps and Comfy's share of launch trade fees under each pool's on-chain split. Creator tax is not included.",
    SupplySideRevenue: "Swap fees earned by liquidity providers, token creators' share of launch trade fees, and all creator tax.",
  },
  breakdownMethodology: {
    Fees: {
      [METRIC.SWAP_FEES]: "Swap fees traders pay in Comfy pools, at the fee rate recorded with each swap. Includes the temporary opening fee the iAI pool charged on buys when it opened on 2026-09-29.",
      "Launch Trade Fees": "Fee charged on every buy and sell of a token launched on Comfy, paid in the quote currency. Includes any opening fee on buys.",
      "Creator Tax": "Optional tax a token's creator sets on buys and sells of that token, paid by traders in the quote currency.",
    },
    Revenue: treasuryMethodology,
    ProtocolRevenue: treasuryMethodology,
    SupplySideRevenue: {
      "Swap Fees To Liquidity Providers": "Pool swap fees left for liquidity providers after the protocol fee.",
      "Launch Trade Fees To Creators": "Token creators' share of launch trade fees, including amounts they direct to other recipients.",
      "Creator Tax To Creators": "All creator tax, paid to the token's creator and the recipients they choose; the protocol takes no share of it.",
    },
  },
};

export default adapter;
