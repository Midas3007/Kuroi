// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console} from "forge-std/console.sol";
import {ForkBase} from "./Base.t.sol";
import {KuroiArb} from "../src/KuroiArb.sol";
import {GapLens} from "../src/lens/GapLens.sol";
import {IERC20} from "../src/interfaces/IERC20.sol";
import {IPoolManager, PoolKey, SwapParams} from "../src/interfaces/IUniswapV4.sol";

contract PoolPusher {
    address constant USDC = 0x754704Bc059F8C67012fEd69BC8A327a5aafb603;
    IPoolManager constant PM = IPoolManager(0x188d586Ddcf52439676Ca21A244753fA19F9Ea8e);

    receive() external payable {}

    function buyMonWithUsdc(uint256 amount) external {
        PM.unlock(abi.encode(amount));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        uint256 amount = abi.decode(data, (uint256));
        PoolKey memory key = PoolKey(address(0), USDC, 500, 10, address(0));
        int256 d =
            PM.swap(key, SwapParams(false, -int256(amount), 1461446703485210103287273052203988822378723970341), "");
        PM.take(address(0), address(this), uint256(uint128(int128(d >> 128))));
        PM.sync(USDC);
        IERC20(USDC).transfer(address(PM), uint256(-int256(int128(d))));
        PM.settle();
        return "";
    }
}

/// @notice Each test replays a gap that really existed on Monad, found by `pnpm replay`.
contract KuroiArbForkTest is ForkBase {
    function _capture(uint256 blockNumber, uint256 id, bool kuruFirst) internal {
        _fork(blockNumber);
        _trade(id, kuruFirst);
    }

    function _trade(uint256 id, bool kuruFirst) internal {
        GapLens.Side memory s = best(id, kuruFirst);
        assertGt(s.bestProfit, 0, "no gap at this block");

        uint256 before = wealth();
        // Allow 100 USDC atoms ($0.0001) for rounding between the quote and the trade.
        uint256 floor = s.bestProfit > 100 ? s.bestProfit - 100 : 0;
        bytes memory data = pack(id, kuruFirst, s.bestIn, floor, block.number + 2);
        vm.prank(executor);
        uint256 g = gasleft();
        (bool ok,) = address(arb).call(data);
        g -= gasleft();
        assertTrue(ok, "trade reverted");
        uint256 gained = wealth() - before;
        assertApproxEqAbs(gained, s.bestProfit, 100, "lens and contract disagree");
        assertGe(gained, floor);
        console.log("in %s, profit %s, gas %s", s.bestIn, gained, g);
    }

    function test_native_v4First() public {
        _capture(131685594, MON, false);
    }

    function test_erc20_kuruFirst() public {
        _capture(131637803, WETH, true);
    }

    function test_erc20_v4First() public {
        _capture(131685594, WETH, false);
    }

    function test_cbBTC_v4First() public {
        _capture(132986053, CBBTC, false);
    }

    function test_wrapped_kuruFirst() public {
        _capture(131113220, ANTX, true);
    }

    function test_wrapped_v4First() public {
        _capture(131339608, ANTX, false);
    }

    /// @dev History had no gap in this direction, so push the v4 price up to make one.
    function test_native_kuruFirst() public {
        _fork(131685594 + 40);
        PoolPusher pusher = new PoolPusher();
        deal(USDC, address(pusher), 100_000e6);
        pusher.buyMonWithUsdc(40_000e6);
        _trade(MON, true);
    }

    /// @dev The account is registered on the first trade, so later trades show the steady-state gas.
    function test_secondTradeOnSameRoute() public {
        _fork(131637803);
        GapLens.Side memory s = best(WETH, true);
        (bool ok,) = fire(pack(WETH, true, s.bestIn / 2, 0, block.number + 2));
        assertTrue(ok);
        _trade(WETH, true);
    }

    function test_revertsWhenProfitIsBelowMinimum() public {
        _fork(131637803);
        GapLens.Side memory s = best(WETH, true);
        (bool ok, bytes memory ret) = fire(pack(WETH, true, s.bestIn, s.bestProfit + 1000, block.number + 2));
        assertFalse(ok);
        assertEq(bytes4(ret), KuroiArb.Unprofitable.selector);
    }

    function test_wrongDirectionCannotLoseMoney() public {
        _fork(131637803);
        uint256 before = wealth();
        (bool ok, bytes memory ret) = fire(pack(WETH, false, 500e6, 0, block.number + 2));
        assertFalse(ok);
        assertEq(bytes4(ret), KuroiArb.Unprofitable.selector);
        assertEq(wealth(), before);
    }

    function test_ownerCollectsBothBalances() public {
        _capture(131685594, WETH, false);
        uint256 onKuru = kuruUsdc();
        assertGt(onKuru, 0);
        vm.startPrank(owner);
        arb.withdrawKuru(USDC, onKuru);
        arb.sweep(USDC);
        vm.stopPrank();
        assertEq(IERC20(USDC).balanceOf(owner), onKuru);
        assertEq(wealth(), 0);
    }
}
