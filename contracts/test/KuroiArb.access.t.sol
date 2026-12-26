// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {KuroiArb} from "../src/KuroiArb.sol";

contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    address public asset;

    constructor(address _asset) {
        asset = _asset;
    }

    function mint(address to, uint256 n) external {
        balanceOf[to] += n;
    }

    function approve(address s, uint256 n) external returns (bool) {
        allowance[msg.sender][s] = n;
        return true;
    }

    function transfer(address to, uint256 n) external returns (bool) {
        balanceOf[msg.sender] -= n;
        balanceOf[to] += n;
        return true;
    }
}

contract MockMarket {
    address public baseToken;
    address public quoteToken;

    constructor(address b, address q) {
        (baseToken, quoteToken) = (b, q);
    }
}

/// @dev Behaves like v4's PoolManager as far as locking goes.
contract MockPoolManager {
    function unlock(bytes calldata data) external returns (bytes memory) {
        return KuroiArb(payable(msg.sender)).unlockCallback(data);
    }
}

/// @notice Who may do what. Runs offline.
contract KuroiArbAccessTest is Test {
    address owner = makeAddr("owner");
    address executor = makeAddr("executor");
    address payee = makeAddr("payee");
    address core = makeAddr("accountCore");
    address morpho = makeAddr("morpho");
    address fastLane = makeAddr("fastLane");
    MockToken usdc = new MockToken(address(0));
    MockToken base = new MockToken(address(0));
    MockToken wrapper = new MockToken(address(base));
    MockPoolManager pm = new MockPoolManager();
    MockMarket market = new MockMarket(address(base), address(usdc));
    KuroiArb arb;

    function setUp() public {
        arb = _deploy(owner, executor);
    }

    function _deploy(address o, address e) internal returns (KuroiArb) {
        return _deployPaying(o, e, payee);
    }

    function _deployPaying(address o, address e, address p) internal returns (KuroiArb) {
        return new KuroiArb(
            KuroiArb.Config(o, e, p, address(pm), core, address(usdc), address(1), address(2), morpho, fastLane),
            new KuroiArb.Route[](0),
            new address[](0)
        );
    }

    function _route() internal view returns (KuroiArb.Route memory) {
        return KuroiArb.Route(address(market), 500, 10, address(base), address(wrapper));
    }

    function _trade(uint256 deadline) internal view returns (bytes memory) {
        return abi.encodePacked(arb.TRADE(), uint8(0), uint8(1), uint64(1e6), uint64(1), uint64(deadline));
    }

    function _expect(address who, bytes memory data, bytes4 err) internal {
        vm.prank(who);
        (bool ok, bytes memory ret) = address(arb).call(data);
        assertFalse(ok);
        assertEq(bytes4(ret), err);
    }

    function testFuzz_onlyExecutorTrades(address who) public {
        vm.assume(who != executor);
        _expect(who, _trade(block.number), KuroiArb.Unauthorized.selector);
    }

    function test_ownerCannotTradeWithColdKey() public {
        _expect(owner, _trade(block.number), KuroiArb.Unauthorized.selector);
    }

    function test_expiresByBlockNumber() public {
        vm.roll(100);
        _expect(executor, _trade(99), KuroiArb.Expired.selector);
        // Block 100 itself is still valid, so this gets past the deadline to the route lookup.
        _expect(executor, _trade(100), KuroiArb.UnknownRoute.selector);
    }

    function test_rejectsMalformedCalls() public {
        _expect(executor, hex"f5000001", KuroiArb.BadCall.selector);
        _expect(executor, abi.encodePacked(bytes4(0xf5000002), new bytes(26)), KuroiArb.BadCall.selector);
        _expect(executor, bytes.concat(_trade(block.number), hex"00"), KuroiArb.BadCall.selector);
    }

    function test_revokedExecutorStopsAtOnce() public {
        vm.prank(owner);
        arb.setExecutor(address(0));
        _expect(executor, _trade(block.number), KuroiArb.Unauthorized.selector);
    }

    function testFuzz_callbackOnlyFromPoolManager(address who) public {
        vm.assume(who != address(pm));
        _expect(who, abi.encodeCall(KuroiArb.unlockCallback, (new bytes(18))), KuroiArb.Unauthorized.selector);
    }

    function testFuzz_liquidationCallbackOnlyFromMorpho(address who) public {
        vm.assume(who != morpho);
        _expect(who, abi.encodeCall(KuroiArb.onMorphoLiquidate, (1, new bytes(72))), KuroiArb.Unauthorized.selector);
    }

    function test_plansExpireAndNeedTheExecutor() public {
        vm.roll(100);
        bytes memory late = abi.encodePacked(arb.PLAN(), uint64(99), new bytes(53));
        _expect(executor, late, KuroiArb.Expired.selector);
        _expect(owner, late, KuroiArb.Unauthorized.selector);
        _expect(executor, abi.encodePacked(arb.PLAN(), uint64(100), new bytes(52)), KuroiArb.BadCall.selector);
    }

    /// @dev Selling what is held here is only for paying a bid, out of what that bid earned.
    function test_executorCannotStartASale() public {
        usdc.mint(address(arb), 1e6);
        bytes memory sale = abi.encodePacked(arb.PLAN(), uint64(block.number), uint8(4), address(usdc), new bytes(60));
        _expect(executor, sale, KuroiArb.BadCall.selector);
    }

    function testFuzz_bidsOnlyThroughTheAuctionAndOnlyFromTheExecutor(address who) public {
        bytes memory data = abi.encodePacked(uint128(0), uint16(0), _trade(block.number));
        bytes4 no = KuroiArb.Unauthorized.selector;
        if (who != fastLane) _expect(who, abi.encodeCall(KuroiArb.fastLaneCall, (executor, 0, data)), no);
        if (who != executor) _expect(fastLane, abi.encodeCall(KuroiArb.fastLaneCall, (who, 0, data)), no);
        // The real thing gets as far as looking up the route.
        _expect(fastLane, abi.encodeCall(KuroiArb.fastLaneCall, (executor, 0, data)), KuroiArb.UnknownRoute.selector);
    }

    function test_refusesToDeployWithOneKeyForBothRoles() public {
        vm.expectRevert(KuroiArb.Unauthorized.selector);
        _deploy(owner, owner);
        vm.expectRevert(KuroiArb.Unauthorized.selector);
        _deploy(address(0), executor);
        vm.expectRevert(KuroiArb.Unauthorized.selector);
        _deployPaying(owner, executor, address(0));
        vm.expectRevert(KuroiArb.Unauthorized.selector);
        _deployPaying(owner, executor, executor);
    }

    /// @dev The case that matters: the bot's key has leaked.
    function test_stolenExecutorKeyCannotMoveFundsOrChangeSettings() public {
        usdc.mint(address(arb), 1e6);
        bytes4 no = KuroiArb.Unauthorized.selector;
        _expect(executor, abi.encodeCall(KuroiArb.setExecutor, (executor)), no);
        _expect(executor, abi.encodeCall(KuroiArb.setRoute, (0, _route())), no);
        _expect(executor, abi.encodeCall(KuroiArb.clearRoute, (0)), no);
        _expect(executor, abi.encodeCall(KuroiArb.setRouter, (executor, true)), no);
        assertEq(usdc.balanceOf(address(arb)), 1e6);

        // It may ask for a sweep, but that only ever pays the payee.
        vm.prank(executor);
        arb.sweep(address(usdc));
        assertEq(usdc.balanceOf(payee), 1e6);
        assertEq(usdc.balanceOf(executor), 0);
    }

    function testFuzz_strangersCannotSweep(address who) public {
        vm.assume(who != owner && who != executor);
        bytes4 no = KuroiArb.Unauthorized.selector;
        _expect(who, abi.encodeCall(KuroiArb.sweep, (address(usdc))), no);
        _expect(who, abi.encodeCall(KuroiArb.withdrawKuru, (address(usdc), 1)), no);
    }

    function test_routeApprovalsAreSetAndCleared() public {
        vm.startPrank(owner);
        arb.setRoute(0, _route());
        assertEq(base.allowance(address(arb), address(wrapper)), type(uint256).max);
        assertEq(base.allowance(address(arb), core), type(uint256).max);
        arb.clearRoute(0);
        assertEq(base.allowance(address(arb), address(wrapper)), 0);
        assertEq(arb.routes(0).market, address(0));
    }

    function test_rejectsMismatchedRoutes() public {
        KuroiArb.Route memory r = _route();
        vm.startPrank(owner);
        r.base = address(usdc);
        vm.expectRevert(KuroiArb.BadCall.selector);
        arb.setRoute(0, r);

        r = _route();
        r.wrapper = address(new MockToken(address(usdc)));
        vm.expectRevert(KuroiArb.BadCall.selector);
        arb.setRoute(0, r);

        r = _route();
        r.market = address(new MockMarket(address(base), address(base)));
        vm.expectRevert(KuroiArb.BadCall.selector);
        arb.setRoute(0, r);
    }

    function test_sweepPaysOnlyThePayee() public {
        usdc.mint(address(arb), 5e6);
        vm.deal(address(arb), 3 ether);
        vm.startPrank(owner);
        arb.sweep(address(usdc));
        arb.sweep(address(0));
        assertEq(usdc.balanceOf(payee), 5e6);
        assertEq(payee.balance, 3 ether);
        assertEq(usdc.balanceOf(owner), 0);
    }
}
