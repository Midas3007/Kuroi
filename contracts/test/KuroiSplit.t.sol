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

/// @notice Runs offline.
contract KuroiSplitTest is Test {
    address me = makeAddr("me");
    address ana = makeAddr("ana");
    address ben = makeAddr("ben");
    address stranger = makeAddr("stranger");
    Token usdc = new Token();
    KuroiSplit split;

    function setUp() public {
        split = _make(me, 40, ana, 30, ben, 30);
    }

    function _make(address a, uint96 pa, address b, uint96 pb, address c, uint96 pc) internal returns (KuroiSplit) {
        KuroiSplit.Member[] memory m = new KuroiSplit.Member[](3);
        m[0] = KuroiSplit.Member(a, pa);
        m[1] = KuroiSplit.Member(b, pb);
        m[2] = KuroiSplit.Member(c, pc);
        return new KuroiSplit(m);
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
        new KuroiSplit(new KuroiSplit.Member[](0));
        vm.expectRevert(KuroiSplit.BadMember.selector);
        new KuroiSplit(new KuroiSplit.Member[](51));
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
        split = new KuroiSplit(m);
        vm.deal(address(split), 50 ether);
        split.pay{gas: 15_000_000}(address(0));
        assertEq(address(uint160(0xA031)).balance, 1 ether);
        assertEq(split.members().length, 50);
    }
}
