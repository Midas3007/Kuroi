// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {KuroiSplit} from "../src/KuroiSplit.sol";

/// @dev Can block a wallet, as USDC can, either by reverting or by returning false.
contract Token {
    mapping(address => uint256) public balanceOf;
    mapping(address => uint8) public blocked;

    function mint(address to, uint256 n) external {
        balanceOf[to] += n;
    }

    function block_(address who, uint8 how) external {
        blocked[who] = how;
    }

    function transfer(address to, uint256 n) external returns (bool) {
        require(blocked[to] != 1, "blocked");
        if (blocked[to] == 2) return false;
        balanceOf[msg.sender] -= n;
        balanceOf[to] += n;
        return true;
    }
}

/// @dev A member that tries to be paid twice.
contract Greedy {
    KuroiSplit split;

    function aim(KuroiSplit s) external {
        split = s;
    }

    receive() external payable {
        split.pay(address(0));
    }
}

/// @dev Stands in for the trading contract and for Aave's oracle.
contract World {
    address public executor;
    mapping(address => uint256) public getAssetPrice;

    function setExecutor(address e) external {
        executor = e;
    }

    function setPrice(address t, uint256 p) external {
        getAssetPrice[t] = p;
    }
}

/// @notice Runs offline.
contract KuroiSplitTest is Test {
    address me = makeAddr("me");
    address ana = makeAddr("ana");
    address ben = makeAddr("ben");
    address stranger = makeAddr("stranger");
    Token usdc = new Token();
    Token wmon = new Token();
    World world = new World();
    address bot = makeAddr("bot");
    address host = makeAddr("host");
    KuroiSplit split;
    /// @dev No costs at first, so that the tests of the shares see only the shares.
    KuroiSplit.Costs costs;

    function setUp() public {
        world.setExecutor(bot);
        world.setPrice(address(wmon), 800_000); // MON at $0.008
        world.setPrice(address(usdc), 1e8);
        costs = KuroiSplit.Costs(address(world), host, address(usdc), address(wmon), address(world), 0, 0);
        split = _make(me, 40, ana, 30, ben, 30);
    }

    function _make(address a, uint96 pa, address b, uint96 pb, address c, uint96 pc) internal returns (KuroiSplit) {
        KuroiSplit.Member[] memory m = new KuroiSplit.Member[](3);
        m[0] = KuroiSplit.Member(a, pa);
        m[1] = KuroiSplit.Member(b, pb);
        m[2] = KuroiSplit.Member(c, pc);
        return new KuroiSplit(m, costs);
    }

    function test_sharesTokensAndMon() public {
        usdc.mint(address(split), 100e6);
        vm.deal(address(split), 10 ether);
        vm.startPrank(stranger);
        split.pay(address(usdc));
        split.pay(address(0));
        assertEq(usdc.balanceOf(me), 40e6);
        assertEq(usdc.balanceOf(ana), 30e6);
        assertEq(usdc.balanceOf(ben), 30e6);
        assertEq(me.balance, 4 ether);
        assertEq(ben.balance, 3 ether);
        assertEq(usdc.balanceOf(stranger), 0);
        // Nothing left: calling again changes nothing.
        split.pay(address(usdc));
        assertEq(usdc.balanceOf(me), 40e6);
    }

    /// @dev Whatever arrives and however it is divided, everyone is within 2 units of their exact share (rounding is
    ///      shared out next time) and no money is lost.
    function testFuzz_paysExactShares(uint96 a, uint96 b, uint96 c, uint128 first, uint128 second) public {
        vm.assume(a > 0 && b > 0 && c > 0);
        split = _make(me, a, ana, b, ben, c);
        usdc.mint(address(split), first);
        split.pay(address(usdc));
        usdc.mint(address(split), second);
        split.pay(address(usdc));
        uint256 all = uint256(first) + second;
        assertApproxEqAbs(usdc.balanceOf(me), all * a / split.totalParts(), 2);
        assertApproxEqAbs(usdc.balanceOf(ana), all * b / split.totalParts(), 2);
        assertEq(
            usdc.balanceOf(me) + usdc.balanceOf(ana) + usdc.balanceOf(ben) + usdc.balanceOf(address(split)), all
        );
        assertLt(usdc.balanceOf(address(split)), 3);
    }

    function test_oneBlockedWalletDoesNotStopTheOthers() public {
        for (uint8 how = 1; how <= 2; ++how) {
            split = _make(me, 40, ana, 30, ben, 30);
            uint256[2] memory had = [usdc.balanceOf(me), usdc.balanceOf(ben)];
            usdc.block_(ana, how);
            usdc.mint(address(split), 100e6);
            split.pay(address(usdc));
            assertEq(usdc.balanceOf(me) - had[0], 40e6);
            assertEq(usdc.balanceOf(ben) - had[1], 30e6);
            assertEq(split.owed(address(usdc), ana), 30e6);
            // What is set aside is not shared out again.
            split.pay(address(usdc));
            assertEq(usdc.balanceOf(me) - had[0], 40e6);

            vm.expectRevert(KuroiSplit.NothingOwed.selector);
            vm.prank(stranger);
            split.claim(address(usdc), stranger);
            // Still blocked, so the claim fails and the money stays claimable.
            vm.expectRevert(KuroiSplit.TransferFailed.selector);
            vm.prank(ana);
            split.claim(address(usdc), ana);

            usdc.block_(ana, 0);
            uint256 before = usdc.balanceOf(ana);
            vm.prank(ana);
            split.claim(address(usdc), ana);
            assertEq(usdc.balanceOf(ana) - before, 30e6);
            assertEq(split.totalOwed(address(usdc)), 0);
            vm.expectRevert(KuroiSplit.NothingOwed.selector);
            vm.prank(ana);
            split.claim(address(usdc), ana);
        }
    }

    function test_aMemberThatCallsBackGetsNothingExtra() public {
        Greedy greedy = new Greedy();
        split = _make(address(greedy), 50, ana, 25, ben, 25);
        greedy.aim(split);
        vm.deal(address(split), 4 ether);
        split.pay(address(0));
        assertEq(address(greedy).balance, 0);
        assertEq(split.owed(address(0), address(greedy)), 2 ether);
        assertEq(ana.balance, 1 ether);
        assertEq(ben.balance, 1 ether);
    }

    function test_tooLittleGasRevertsInsteadOfSkippingSomeone() public {
        vm.deal(address(split), 10 ether);
        vm.expectRevert(KuroiSplit.MoreGas.selector);
        split.pay{gas: 280_000}(address(0));
        assertEq(address(split).balance, 10 ether);
        split.pay(address(0));
        assertEq(split.totalOwed(address(0)), 0);
        assertEq(address(split).balance, 0);
    }

    function test_onlyAMemberCanMoveTheirOwnShare() public {
        address next = makeAddr("ana's new wallet");
        vm.expectRevert(KuroiSplit.NotMember.selector);
        vm.prank(stranger);
        split.changeWallet(stranger);
        vm.startPrank(ana);
        vm.expectRevert(KuroiSplit.BadMember.selector);
        split.changeWallet(me);
        vm.expectRevert(KuroiSplit.BadMember.selector);
        split.changeWallet(address(0));
        split.changeWallet(next);
        vm.expectRevert(KuroiSplit.NotMember.selector);
        split.changeWallet(ana);
        vm.stopPrank();
        usdc.mint(address(split), 100e6);
        split.pay(address(usdc));
        assertEq(usdc.balanceOf(next), 30e6);
        assertEq(usdc.balanceOf(ana), 0);
        assertEq(usdc.balanceOf(me), 40e6);
    }

    function test_refusesBadLists() public {
        vm.expectRevert(KuroiSplit.BadMember.selector);
        new KuroiSplit(new KuroiSplit.Member[](0), costs);
        vm.expectRevert(KuroiSplit.BadMember.selector);
        new KuroiSplit(new KuroiSplit.Member[](51), costs);
        vm.expectRevert(KuroiSplit.BadMember.selector);
        _make(me, 40, me, 30, ben, 30);
        vm.expectRevert(KuroiSplit.BadMember.selector);
        _make(me, 40, address(0), 30, ben, 30);
        vm.expectRevert(KuroiSplit.BadMember.selector);
        _make(me, 40, ana, 0, ben, 30);
    }

    /// @dev The largest list still fits comfortably in one transaction.
    function test_fiftyMembers() public {
        KuroiSplit.Member[] memory m = new KuroiSplit.Member[](50);
        for (uint256 i; i < 50; ++i) {
            m[i] = KuroiSplit.Member(address(uint160(0xA000 + i)), 2);
        }
        split = new KuroiSplit(m, costs);
        vm.deal(address(split), 50 ether);
        split.pay{gas: 15_000_000}(address(0));
        assertEq(address(uint160(0xA031)).balance, 1 ether);
        assertEq(split.members().length, 50);
    }

    // ─── Costs ──────────────────────────────────────────────────────────────────────────────────────────

    /// @dev 300 MON of gas, which is $2.40, and $0.50 a day for hosting.
    function _withCosts() internal {
        costs.gasTarget = 300 ether;
        costs.hostingPerDay = 0.5e6;
        split = _make(me, 40, ana, 30, ben, 30);
    }

    function test_gasThenHostingThenShares() public {
        _withCosts();
        vm.warp(block.timestamp + 2 days);
        vm.deal(bot, 100 ether);
        usdc.mint(address(split), 102.6e6);
        // A member calling it gets the same result as the bot.
        vm.prank(ben);
        split.pay(address(usdc));
        assertEq(usdc.balanceOf(bot), 1.6e6); // 200 MON short, at $0.008
        assertEq(usdc.balanceOf(host), 1e6);
        assertEq(usdc.balanceOf(me), 40e6);
        assertEq(usdc.balanceOf(ana), 30e6);
        assertEq(split.hostingDue(), 0);
        // The bot has not swapped it yet. It still counts, so nothing more is taken.
        usdc.mint(address(split), 100e6);
        split.pay(address(usdc));
        assertEq(usdc.balanceOf(bot), 1.6e6);
        assertEq(usdc.balanceOf(me), 80e6);
    }

    function test_gasFromMonAndWmonNeedsNoPrice() public {
        _withCosts();
        world.setPrice(address(wmon), 0);
        vm.deal(address(split), 200 ether);
        split.pay(address(0));
        assertEq(bot.balance, 200 ether);
        assertEq(me.balance, 0);
        wmon.mint(address(split), 200 ether);
        split.pay(address(wmon));
        assertEq(wmon.balanceOf(bot), 100 ether);
        assertEq(wmon.balanceOf(me), 40 ether);
    }

    function test_withoutAPriceUsdcIsSharedInFull() public {
        _withCosts();
        world.setPrice(address(usdc), 0);
        usdc.mint(address(split), 100e6);
        split.pay(address(usdc));
        assertEq(usdc.balanceOf(bot), 0);
        assertEq(usdc.balanceOf(me), 40e6);
    }

    function test_aPoorDayStaysDue() public {
        _withCosts();
        vm.deal(bot, 300 ether);
        vm.warp(block.timestamp + 10 days);
        usdc.mint(address(split), 2e6);
        split.pay(address(usdc));
        assertEq(usdc.balanceOf(host), 2e6);
        assertEq(usdc.balanceOf(me), 0);
        assertEq(split.hostingDue(), 3e6);
        usdc.mint(address(split), 13e6);
        split.pay(address(usdc));
        assertEq(usdc.balanceOf(host), 5e6);
        assertEq(usdc.balanceOf(me), 4e6);
    }

    /// @dev The case that matters: a thief empties the bot's wallet over and over to draw more gas.
    function test_stolenBotKeyDrawsAtMostOneTankADay() public {
        _withCosts();
        address thief = makeAddr("thief");
        // Not `block.timestamp`: the optimizer would read it again after each warp.
        uint256 from = vm.getBlockTimestamp();
        for (uint256 i; i < 48; ++i) {
            vm.warp(from + i * 1 hours);
            usdc.mint(address(split), 100e6);
            split.pay(address(usdc));
            uint256 got = usdc.balanceOf(bot);
            vm.prank(bot);
            usdc.transfer(thief, got);
        }
        assertEq(vm.getBlockTimestamp(), from + 47 hours);
        // One tank at the start and one for each day after: under 3 x $2.40 in two days, out of $4,800.
        assertLe(usdc.balanceOf(thief), 7.2e6);
        assertGt(usdc.balanceOf(thief), 7e6);
        // The owner revokes the key on the trading contract, and that ends it.
        world.setExecutor(address(0));
        vm.warp(from + 10 days);
        usdc.mint(address(split), 100e6);
        split.pay(address(usdc));
        assertEq(usdc.balanceOf(bot), 0);
    }

    function test_onlyTheBotCanWaiveItsGas() public {
        _withCosts();
        vm.deal(address(split), 100 ether);
        vm.expectRevert(KuroiSplit.NotBot.selector);
        vm.prank(me);
        split.payWithoutGas(address(0));
        vm.prank(bot);
        split.payWithoutGas(address(0));
        assertEq(bot.balance, 0);
        assertEq(me.balance, 40 ether);
    }

    /// @dev With costs on, no caller can make one fail by choosing the gas.
    function testFuzz_noGasLimitSkipsAPayment(uint256 limit) public {
        _withCosts();
        vm.warp(block.timestamp + 2 days);
        usdc.mint(address(split), 102.6e6);
        limit = bound(limit, 100_000, 3_000_000);
        try split.pay{gas: limit}(address(usdc)) {
            assertEq(usdc.balanceOf(bot), 2.4e6);
            assertEq(usdc.balanceOf(host), 1e6);
            assertEq(split.totalOwed(address(usdc)), 0);
        } catch {
            assertEq(usdc.balanceOf(address(split)), 102.6e6);
        }
    }

    function testFuzz_costsNeverExceedWhatIsThere(uint96 amount, uint96 botHas, uint32 time) public {
        _withCosts();
        vm.warp(block.timestamp + time);
        vm.deal(bot, botHas);
        usdc.mint(address(split), amount);
        split.pay(address(usdc));
        uint256 shared = usdc.balanceOf(me) + usdc.balanceOf(ana) + usdc.balanceOf(ben);
        assertEq(shared + usdc.balanceOf(bot) + usdc.balanceOf(host) + usdc.balanceOf(address(split)), amount);
        assertLe(usdc.balanceOf(bot), 2.4e6);
        assertLe(usdc.balanceOf(host), uint256(0.5e6) * time / 1 days);
    }
}
