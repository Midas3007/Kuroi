// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console} from "forge-std/console.sol";
import {ForkBase} from "./Base.t.sol";
import {KuroiArb} from "../src/KuroiArb.sol";
import {IKuruAccountCore} from "../src/interfaces/IKuru.sol";
import {IERC20} from "../src/interfaces/IERC20.sol";

/// @dev Stands in for an aggregator: swaps at the rate in the calldata, or misbehaves.
contract MockRouter {
    function fill(address tokenIn, uint256 take, address tokenOut, uint256 give) external payable {
        if (take > 0) _move(tokenIn, msg.sender, address(this), take);
        if (give > 0) _call(tokenOut, abi.encodeWithSignature("transfer(address,uint256)", msg.sender, give));
    }

    function _move(address t, address from, address to, uint256 n) internal {
        _call(t, abi.encodeWithSignature("transferFrom(address,address,uint256)", from, to, n));
    }

    function _call(address t, bytes memory data) internal {
        (bool ok,) = t.call(data);
        require(ok, "router: token call failed");
    }
}

/// @dev A made-up market or pool, as someone holding a stolen executor key might write one.
contract FakeVenue {
    address immutable target;
    address immutable token;
    uint256 immutable greed;

    constructor(address _target, address _token, uint256 _greed) {
        (target, token, greed) = (_target, _token, _greed);
    }

    /// Kuru's `swap`: claims a payout that never happened.
    function swap(uint40, bool, uint128 amountIn, uint128, uint64) external view returns (uint128, uint128) {
        return (amountIn, uint128(greed));
    }

    /// Uniswap v3's `swap`: asks to be paid `greed`, twice.
    function swap(address, bool, int256, uint160, bytes calldata data) external returns (int256, int256) {
        KuroiArb(payable(target)).uniswapV3SwapCallback(int256(greed), -1, data);
        try KuroiArb(payable(target)).uniswapV3SwapCallback(int256(greed), -1, data) {
            IERC20(token).transfer(msg.sender, 0);
        } catch {}
        return (int256(greed), 0);
    }

    function exchange(int128, int128, uint256 amount, uint256) external {
        (bool ok,) = token.call(
            abi.encodeWithSignature("transferFrom(address,address,uint256)", msg.sender, address(this), amount)
        );
        require(ok);
    }
}

/// @notice Replays real liquidations: fork the state just before each one, then take it with our contract.
contract PlansForkTest is ForkBase {
    address constant WBTC = 0x0555E30da8f98308EdB960aa94C0Db47230d2B9c;
    address constant CB = 0xd18B7EC58Cdf4876f6AFebd3Ed1730e4Ce10414b;
    address constant ETH = 0xEE8c0E9f1BFFb4Eb878d8f15f368A02a35481242;
    address constant SHMON = 0x1B68626dCa36c7fE922fD2d55E4f631d962dE19c;
    address constant SMON = 0xA3227C5969757783154C60bF0bC1944180ed81B9;
    address constant LST_POOL = 0x74d80eE400D3026FDd2520265cC98300710b25D4;

    function _v4(address next, uint24 fee, int24 spacing) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(0), next, fee, spacing);
    }

    function _wmonToUsdc() internal pure returns (bytes memory) {
        return bytes.concat(abi.encodePacked(uint8(4), address(0)), _v4(USDC, 500, 10));
    }

    function _plan(uint8 kind, address token, uint256 amount, uint256 min, bytes memory body)
        internal
        view
        returns (bytes memory)
    {
        return abi.encodePacked(arb.PLAN(), uint64(block.number + 2), kind, token, uint128(amount), uint128(min), body);
    }

    function _take(string memory name, address token, bytes memory plan) internal returns (uint256 profit) {
        uint256 before = IERC20(token).balanceOf(address(arb));
        vm.prank(executor);
        uint256 g = gasleft();
        (bool ok, bytes memory ret) = address(arb).call(plan);
        g -= gasleft();
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        profit = IERC20(token).balanceOf(address(arb)) - before;
        assertEq(profit, abi.decode(ret, (uint256)), "returned profit differs from the balance");
        console.log(name);
        console.log("  profit", profit, "gas", g);
    }

    function _aave(address collateral, address debt, address user, uint256 repay, bytes memory hops)
        internal
        view
        returns (bytes memory)
    {
        return _plan(1, debt, repay, 1, abi.encodePacked(collateral, user, hops));
    }

    function _morpho(bytes32 id, address loan, address user, uint256 seize, uint256 shares, bytes memory hops)
        internal
        view
        returns (bytes memory)
    {
        return _plan(2, loan, 0, 1, abi.encodePacked(id, user, uint128(seize), shares, hops));
    }

    function test_aave_WBTC() public {
        _fork(127987304);
        bytes memory hops = bytes.concat(_v4(CB, 100, 1), _v4(USDC, 500, 10));
        uint256 p = _take(
            "Aave WBTC/USDC, bonus $1141",
            USDC,
            _aave(WBTC, USDC, 0x29AC23948DF7ba0FF99C08Ce29a848d019d254F9, 12683794042, hops)
        );
        assertGt(p, 900e6);
    }

    function test_aave_WMON() public {
        _fork(129816885);
        uint256 p = _take(
            "Aave WMON/USDC, bonus $602",
            USDC,
            _aave(WMON, USDC, 0x7aD3486DA9DC64B6e6e21f9C1fA8BD584E7d16C8, 4457784573, _wmonToUsdc())
        );
        assertGt(p, 350e6); // selling this much WMON into one pool in a crash costs $220
    }

    function test_aave_WMON_splitAcrossTwoPools() public {
        _fork(129816885);
        bytes memory viaV3 = abi.encodePacked(uint8(6), USDC, 0x659bD0BC4167BA25c62E05656F78043E7eD4a9da);
        bytes memory hops =
            bytes.concat(abi.encodePacked(uint8(7), WMON, uint16(5000), uint16(viaV3.length)), viaV3, _wmonToUsdc());
        uint256 p = _take(
            "Aave WMON/USDC, half sold on v3 and half on v4",
            USDC,
            _aave(WMON, USDC, 0x7aD3486DA9DC64B6e6e21f9C1fA8BD584E7d16C8, 4457784573, hops)
        );
        assertGt(p, 440e6, "no better than one pool");
    }

    function test_aave_shMON() public {
        _fork(127176721);
        bytes memory hops = bytes.concat(abi.encodePacked(uint8(3), WMON, LST_POOL, uint8(1), uint8(0)), _wmonToUsdc());
        uint256 p = _take(
            "Aave shMON/USDC, bonus $122",
            USDC,
            _aave(SHMON, USDC, 0xaAcFd199e3e5c1f750978a3b6ca4E9150571B9A2, 903572972, hops)
        );
        assertGt(p, 80e6);
    }

    function test_aave_debtInWMON() public {
        _fork(125025000);
        bytes memory hops = abi.encodePacked(uint8(3), WMON, LST_POOL, uint8(2), uint8(0));
        uint256 p = _take(
            "Aave sMON/WMON, bonus $182",
            WMON,
            _aave(SMON, WMON, 0xe27CE40C0aCF0a613c07593Cfbe66AF00259695C, 126787566048578628205846, hops)
        );
        assertGt(p, 10_000e18);
    }

    function test_morpho_WBTC() public {
        _forkAt(0x6724aa31521c4218fa37146dded891e99ef83730708c3ada5322c2673a6f7a4b);
        uint256 p = _take(
            "Morpho WBTC/USDC, bonus $211",
            USDC,
            _morpho(
                0xe35c5abc6418b6319b014e07aa3c86163a870a957284128f03cf7a9e414f8899,
                USDC,
                0x84645E1578145b29713fA9A7dF258c3C96177B34,
                11582363,
                0,
                bytes.concat(_v4(CB, 100, 1), _v4(USDC, 500, 10))
            )
        );
        assertGt(p, 100e6);
    }

    /// @dev Outside the v4 lock, sold through a router.
    function test_morpho_direct() public {
        _forkAt(0x6724aa31521c4218fa37146dded891e99ef83730708c3ada5322c2673a6f7a4b);
        vm.etch(router, type(MockRouter).runtimeCode);
        deal(USDC, router, 100_000e6);
        bytes memory body = abi.encodePacked(
            bytes32(0xe35c5abc6418b6319b014e07aa3c86163a870a957284128f03cf7a9e414f8899),
            0x84645E1578145b29713fA9A7dF258c3C96177B34,
            uint128(11582363),
            uint256(0),
            _quote(USDC, WBTC, 11582363, USDC, 9_990e6)
        );
        assertGt(_take("Morpho WBTC/USDC through a router, no v4 lock", USDC, _plan(3, USDC, 0, 1, body)), 100e6);
        // Borrowing needs the lock, so it cannot be done this way.
        vm.prank(executor);
        (bool ok,) = address(arb).call(_plan(3, USDC, 1e6, 0, body));
        assertFalse(ok);
    }

    function test_morpho_WETH_byShares() public {
        // Opened by a price update in its own block, so replay that block up to the winner's transaction.
        _forkAt(0x1096d07374eecd705c464ad7f0bf97598e5a4aafcbe411837a1dbe0fd1e7d8ea);
        uint256 p = _take(
            "Morpho WETH/USDC, bonus $277",
            USDC,
            _morpho(
                0x409f2824aee2d8391d4a5924935e13312e157055e262b923b60c9dcb47e6311d,
                USDC,
                0x4e97b5517Ca6e53c7ba681A96d654f7F8B527034,
                0,
                6139897482492392,
                _v4(USDC, 500, 10)
            )
        );
        assertGt(p, 100e6);
    }

    function test_v3Exit() public {
        _fork(129816885);
        bytes memory hops = abi.encodePacked(uint8(6), USDC, 0x63e48B725540A3Db24ACF6682a29f877808C53F2);
        uint256 p = _take(
            "Aave WMON/USDC, $200 of it, sold on PancakeSwap v3",
            USDC,
            _aave(WMON, USDC, 0x7aD3486DA9DC64B6e6e21f9C1fA8BD584E7d16C8, 200e6, hops)
        );
        assertGt(p, 5e6);
    }

    function test_healthyLoanCannotBeTouched() public {
        _fork(129816700);
        bytes memory plan = _aave(WMON, USDC, 0x7aD3486DA9DC64B6e6e21f9C1fA8BD584E7d16C8, 4457784573, _wmonToUsdc());
        vm.prank(executor);
        (bool ok,) = address(arb).call(plan);
        assertFalse(ok);
    }

    // ─── Signed quotes ──────────────────────────────────────────────────────────────────────────────────

    function _quote(address next, address tokenIn, uint256 take, address tokenOut, uint256 give)
        internal
        view
        returns (bytes memory)
    {
        bytes memory data = abi.encodeCall(MockRouter.fill, (tokenIn, take, tokenOut, give));
        return abi.encodePacked(uint8(2), next, router, uint16(data.length), data);
    }

    function _armRouter() internal {
        _fork(131637803);
        vm.etch(router, type(MockRouter).runtimeCode);
        deal(ETH, router, 10e18);
        deal(USDC, router, 100_000e6);
        deal(USDC, address(arb), 5_000e6); // earlier profit, which must never move
    }

    function test_rfq_quoteFirstThenKuru() public {
        _armRouter();
        // The quote sells 1 WETH for $1000, well under the market.
        bytes memory hops =
            bytes.concat(_quote(ETH, USDC, 1000e6, ETH, 1e18), abi.encodePacked(uint8(1), USDC, route(WETH).market));
        assertGt(_take("RFQ then Kuru", USDC, _plan(0, USDC, 1000e6, 100e6, hops)), 100e6);
    }

    function test_rfq_v4FirstThenQuote() public {
        _armRouter();
        bytes memory hops = bytes.concat(_v4(ETH, 500, 10), _quote(USDC, ETH, 0.2e18, USDC, 1500e6));
        assertGt(_take("v4 then RFQ", USDC, _plan(0, USDC, 1000e6, 100e6, hops)), 400e6);
    }

    function test_rfq_cannotUseAnUnapprovedRouter() public {
        _armRouter();
        vm.prank(owner);
        arb.setRouter(router, false);
        _refused(bytes.concat(_quote(ETH, USDC, 1000e6, ETH, 1e18), _v4(USDC, 500, 10)));
    }

    /// @dev The money at risk is the 5,000 USDC of earlier profit sitting in the contract.
    function test_rfq_badRouterCannotTouchHeldProfit() public {
        _armRouter();
        _refused(_quote(USDC, USDC, 1000e6, USDC, 0)); // takes the loan, returns nothing
        _refused(_quote(USDC, USDC, 1001e6, USDC, 2000e6)); // reaches for more than this step may spend
        _refused(_quote(USDC, USDC, 1000e6, USDC, 999e6)); // returns too little
        _refused(_quote(ETH, USDC, 1000e6, ETH, 1e18)); // stops halfway, holding WETH
    }

    /// @dev Profit from `_v4First` waits in our Kuru account. A fake market must not be able to walk it out.
    function test_fakeKuruMarketCannotDrainHeldKuruBalance() public {
        _armRouter();
        vm.startPrank(address(arb));
        IKuruAccountCore(ACCOUNT_CORE).deposit(address(arb), USDC, 3_000e6);
        vm.stopPrank();
        uint256 all = wealth();
        address fake = address(new FakeVenue(address(arb), USDC, 3_000e6));
        bytes memory hops = bytes.concat(
            _v4(ETH, 500, 10),
            abi.encodePacked(uint8(1), USDC, fake),
            abi.encodePacked(uint8(3), ETH, fake, uint8(0), uint8(1))
        );
        vm.prank(executor);
        (bool ok,) = address(arb).call(_plan(0, USDC, 0, 0, hops));
        ok;
        assertEq(wealth(), all);
        vm.prank(executor);
        (ok,) = address(arb).call(_plan(0, USDC, 1000e6, 0, hops));
        assertFalse(ok);
        assertEq(wealth(), all);
    }

    function test_fakeV3PoolCannotOvercharge() public {
        _armRouter();
        uint256 all = wealth();
        // Within the step's amount it can take the loan, but then the loan cannot be repaid. Above it, refused.
        for (uint256 greed = 1000e6; greed <= 1001e6; greed += 1e6) {
            address fake = address(new FakeVenue(address(arb), USDC, greed));
            _refused(abi.encodePacked(uint8(6), ETH, fake));
            _refused(bytes.concat(abi.encodePacked(uint8(6), USDC, fake)));
        }
        assertEq(wealth(), all);
        vm.expectRevert(KuroiArb.Unauthorized.selector);
        arb.uniswapV3SwapCallback(1, 0, abi.encode(USDC));
        vm.expectRevert(KuroiArb.Unauthorized.selector);
        arb.pancakeV3SwapCallback(0, 1, abi.encode(USDC));
    }

    function _refused(bytes memory hops) internal {
        bytes memory plan = _plan(0, USDC, 1000e6, 0, hops);
        vm.prank(executor);
        (bool ok,) = address(arb).call(plan);
        assertFalse(ok);
        assertEq(IERC20(USDC).balanceOf(address(arb)), 5_000e6);
        assertEq(IERC20(USDC).allowance(address(arb), router), 0);
    }
}
