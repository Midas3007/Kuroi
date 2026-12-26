// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console} from "forge-std/console.sol";
import {ForkBase} from "./Base.t.sol";
import {KuroiArb} from "../src/KuroiArb.sol";
import {GapLens} from "../src/lens/GapLens.sol";
import {IERC20} from "../src/interfaces/IERC20.sol";

/// @dev The one function we use of FastLane's auction.
interface IAuction {
    function flashExecutionBid(
        uint256 bidAmount,
        bytes32[] calldata txHashes,
        uint256 targetBlockNumber,
        bool executeOnLoss,
        bool payBidOnFail,
        address searcherToAddress,
        bytes calldata searcherCallData
    ) external payable;
}

/// @notice Bids through FastLane's real auction contract, for a loan and gaps that really existed.
contract BidsForkTest is ForkBase {
    address constant WBTC = 0x0555E30da8f98308EdB960aa94C0Db47230d2B9c;
    address constant CB = 0xd18B7EC58Cdf4876f6AFebd3Ed1730e4Ce10414b;

    function _v4(address next, uint24 fee, int24 spacing) internal pure returns (bytes memory) {
        return abi.encodePacked(uint8(0), next, fee, spacing);
    }

    /// @dev The $1,141 loan, which FastLane's winner took for a bid of 16%.
    function _loan() internal returns (bytes memory) {
        _fork(127987304);
        bytes memory hops = bytes.concat(_v4(CB, 100, 1), _v4(USDC, 500, 10));
        return abi.encodePacked(
            arb.PLAN(),
            uint64(block.number + 2),
            uint8(1),
            USDC,
            uint128(12683794042),
            uint128(1),
            WBTC,
            0x29AC23948DF7ba0FF99C08Ce29a848d019d254F9,
            hops
        );
    }

    function _wrap(uint256 sold, bytes memory call) internal pure returns (bytes memory) {
        bytes memory hops = _v4(address(0), 500, 10);
        return abi.encodePacked(uint128(sold), uint16(hops.length), hops, call);
    }

    function _bid(address from, uint256 bid, bytes memory data) internal {
        // The fork is at the end of a block, whose auction may have been won already.
        vm.roll(block.number + 1);
        bytes32[] memory top = new bytes32[](1);
        vm.prank(from, from);
        uint256 g = gasleft();
        IAuction(FASTLANE).flashExecutionBid(bid, top, block.number + 2, false, false, address(arb), data);
        console.log("gas with the auction", g - gasleft());
    }

    function test_paysForALoanOutOfItsProfit() public {
        bytes memory plan = _loan();
        uint256 snap = vm.snapshotState();
        (bool ok, bytes memory ret) = fire(plan);
        assertTrue(ok);
        uint256 profit = abi.decode(ret, (uint256));
        vm.revertToState(snap);

        deal(address(arb), 3 ether);
        uint256 bid = 4000 ether;
        vm.expectEmit(address(arb));
        emit KuroiArb.Bid(USDC, 200e6, bid);
        _bid(executor, bid, _wrap(200e6, plan));
        assertEq(IERC20(USDC).balanceOf(address(arb)), profit - 200e6);
        console.log("MON left over", (address(arb).balance - 3 ether) / 1e18);
        assertGt(address(arb).balance, 3 ether, "what the sale brought beyond the bid stays ours");
        assertEq(executor.balance, 0);
    }

    function test_losingCostsNothingButGas() public {
        bytes memory plan = _loan();
        deal(address(arb), 1_000_000 ether);
        deal(USDC, address(arb), 5000e6);
        // The bid is more than the sale brings in. What we hold must not make up for it.
        _bid(executor, 900_000 ether, _wrap(200e6, plan));
        // Selling more than this trade earned.
        _bid(executor, 1 ether, _wrap(4000e6, plan));
        assertEq(address(arb).balance, 1_000_000 ether);
        assertEq(IERC20(USDC).balanceOf(address(arb)), 5000e6);
    }

    function test_onlyOurOwnBids() public {
        bytes memory data = _wrap(200e6, _loan());
        _bid(makeAddr("stranger"), 1 ether, data);
        assertEq(IERC20(USDC).balanceOf(address(arb)), 0, "a stranger's bid runs nothing");
        vm.expectRevert(KuroiArb.Unauthorized.selector);
        arb.fastLaneCall(executor, 0, data);
        vm.prank(executor);
        vm.expectRevert(KuroiArb.Unauthorized.selector);
        arb.fastLaneCall(executor, 0, data);
    }

    function test_paysForAGapOutOfTheKuruAccount() public {
        _gap(131685594, WETH, false);
    }

    function test_paysForAGapKeptAsUsdc() public {
        _gap(131637803, WETH, true);
    }

    function _gap(uint256 blockNumber, uint256 id, bool kuruFirst) internal {
        _fork(blockNumber);
        GapLens.Side memory s = best(id, kuruFirst);
        uint256 sold = s.bestProfit / 2;
        _bid(executor, 0.1 ether, _wrap(sold, pack(id, kuruFirst, s.bestIn, 1, block.number + 2)));
        assertApproxEqAbs(wealth(), s.bestProfit - sold, 100);
        assertGt(address(arb).balance, 0);
    }
}
