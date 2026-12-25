// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IKuruOrderBook} from "../interfaces/IKuru.sol";
import {IERC4626} from "../interfaces/IERC20.sol";
import {PoolKey, IV4Quoter} from "../interfaces/IUniswapV4.sol";

/// @notice Read-only helper that finds the best-sized Kuru <-> Uniswap v4 round trip.
/// @dev It holds nothing and can change nothing. The bot runs it through `eth_call`, so one RPC call returns every route
///      priced against one consistent block. A state override supplies its code, also for past blocks on archive nodes.
///      In live mode the bot puts it on chain, so that its code need not be sent with every request.
///      All profits are in quote atoms, after both venues' trading fees and before gas.
contract GapLens {
    struct Route {
        address market;
        PoolKey key;
        /// @dev true when USDC is currency0 of the v4 pool.
        bool quoteIsC0;
        /// @dev ERC-4626 wrapper sold in the v4 pool, or address(0) when both venues trade the same token.
        address wrapper;
    }

    struct Side {
        /// @dev Edge at the probe size, in 1/100 bps. type(int256).min when a venue could not fill it.
        int256 probeEdge;
        uint256 bestIn;
        uint256 bestProfit;
        /// @dev Base amount moved between venues at the best size, in Kuru base atoms.
        uint256 bestBase;
    }

    struct RouteResult {
        uint32 bid;
        uint32 ask;
        /// @dev [0] buy on Kuru, sell on v4. [1] buy on v4, sell on Kuru.
        Side[2] sides;
    }

    function scan(Route[] calldata routes, IV4Quoter quoter, uint128 probe, uint128 maxIn, uint256 steps)
        external
        returns (uint256 blockNumber, uint256 timestamp, RouteResult[] memory out)
    {
        blockNumber = block.number;
        timestamp = block.timestamp;
        out = new RouteResult[](routes.length);
        for (uint256 i; i < routes.length; ++i) {
            Route calldata r = routes[i];
            try IKuruOrderBook(r.market).bestBidAsk() returns (uint32 b, uint32 a) {
                (out[i].bid, out[i].ask) = (b, a);
            } catch {}
            out[i].sides[0] = _best(r, quoter, true, probe, maxIn, steps);
            out[i].sides[1] = _best(r, quoter, false, probe, maxIn, steps);
        }
    }

    function _best(Route calldata r, IV4Quoter q, bool kuruFirst, uint256 probe, uint256 maxIn, uint256 steps)
        internal
        returns (Side memory s)
    {
        (int256 p, uint256 base) = profit(r, q, kuruFirst, probe);
        if (p == type(int256).min) {
            s.probeEdge = p;
            return s;
        }
        s.probeEdge = p * 1e6 / int256(probe);
        if (p <= 0) return s;
        (s.bestIn, s.bestProfit, s.bestBase) = (probe, uint256(p), base);

        // Profit is concave in size: double until it stops improving, then ternary search the bracket.
        uint256 x = probe;
        while (x < maxIn) {
            x = x * 2 > maxIn ? maxIn : x * 2;
            (p, base) = profit(r, q, kuruFirst, x);
            if (p <= int256(s.bestProfit)) break;
            (s.bestIn, s.bestProfit, s.bestBase) = (x, uint256(p), base);
        }
        uint256 lo = s.bestIn / 2;
        uint256 hi = s.bestIn * 2 > maxIn ? maxIn : s.bestIn * 2;
        for (uint256 i; i < steps && hi > lo + 2; ++i) {
            uint256 m1 = lo + (hi - lo) / 3;
            uint256 m2 = hi - (hi - lo) / 3;
            (int256 p1, uint256 b1) = profit(r, q, kuruFirst, m1);
            (int256 p2, uint256 b2) = profit(r, q, kuruFirst, m2);
            if (p1 > int256(s.bestProfit)) (s.bestIn, s.bestProfit, s.bestBase) = (m1, uint256(p1), b1);
            if (p2 > int256(s.bestProfit)) (s.bestIn, s.bestProfit, s.bestBase) = (m2, uint256(p2), b2);
            if (p1 < p2) lo = m1;
            else hi = m2;
        }
    }

    /// @return p Quote atoms gained, or type(int256).min when either venue cannot fill the whole size.
    function profit(Route calldata r, IV4Quoter q, bool kuruFirst, uint256 quoteIn)
        public
        returns (int256 p, uint256 base)
    {
        if (kuruFirst) {
            IKuruOrderBook.SwapResult memory k;
            try IKuruOrderBook(r.market).estimateSwap(true, uint128(quoteIn)) returns (
                IKuruOrderBook.SwapResult memory res
            ) {
                k = res;
            } catch {
                return (type(int256).min, 0);
            }
            // A thin book fills only part of the budget; judge the trade on what it actually spent.
            if (k.amountOut == 0 || uint256(k.amountInUsed) * 100 < quoteIn * 99) return (type(int256).min, 0);
            base = k.amountOut;
            uint256 sell = r.wrapper == address(0) ? base : IERC4626(r.wrapper).previewDeposit(base);
            (bool ok, uint256 got) = _v4(r, q, !r.quoteIsC0, sell);
            if (!ok) return (type(int256).min, 0);
            return (int256(got) - int256(uint256(k.amountInUsed)), base);
        }
        (bool ok2, uint256 bought) = _v4(r, q, r.quoteIsC0, quoteIn);
        if (!ok2 || bought == 0) return (type(int256).min, 0);
        base = r.wrapper == address(0) ? bought : IERC4626(r.wrapper).previewRedeem(bought);
        try IKuruOrderBook(r.market).estimateSwap(false, uint128(base)) returns (IKuruOrderBook.SwapResult memory res) {
            if (uint256(res.amountInUsed) * 10_000 < base * 9_999) return (type(int256).min, 0);
            return (int256(uint256(res.amountOut)) - int256(quoteIn), base);
        } catch {
            return (type(int256).min, 0);
        }
    }

    function _v4(Route calldata r, IV4Quoter q, bool zeroForOne, uint256 amountIn) internal returns (bool, uint256) {
        try q.quoteExactInputSingle(
            IV4Quoter.QuoteExactSingleParams(r.key, zeroForOne, uint128(amountIn), "")
        ) returns (
            uint256 out, uint256
        ) {
            return (true, out);
        } catch {
            return (false, 0);
        }
    }
}
