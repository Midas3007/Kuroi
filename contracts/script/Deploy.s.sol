// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {KuroiArb} from "../src/KuroiArb.sol";

/// @notice Deploys KuroiArb with the owner's (cold) key and turns on the chosen routes.
/// @dev    ROUTES is a comma-separated list of route ids, matching bot/src/config.ts. Start with one.
///
///         EXECUTOR=0x... ROUTES=2 forge script script/Deploy.s.sol --rpc-url monad --account <owner keystore>
///
///         That is a dry run. Add --broadcast to deploy for real.
contract Deploy is Script {
    address constant POOL_MANAGER = 0x188d586Ddcf52439676Ca21A244753fA19F9Ea8e;
    address constant ACCOUNT_CORE = 0x264123a9B96Cc1193944cC25C188f1bD3dFa670e;
    address constant USDC = 0x754704Bc059F8C67012fEd69BC8A327a5aafb603;

    function run() external returns (KuroiArb arb) {
        require(block.chainid == 143, "these addresses are for Monad mainnet only");
        address executor = vm.envAddress("EXECUTOR");
        uint256[] memory ids = vm.envUint("ROUTES", ",");

        vm.startBroadcast();
        (, address owner,) = vm.readCallers();
        require(owner != executor, "owner and executor must be different keys");
        arb = new KuroiArb(owner, executor, POOL_MANAGER, ACCOUNT_CORE, USDC);
        for (uint256 i; i < ids.length; i++) {
            arb.setRoute(ids[i], _route(ids[i]));
        }
        vm.stopBroadcast();
        console.log("KuroiArb", address(arb));
        console.log("owner", owner);
        console.log("executor", executor);
    }

    /// @dev Same order as ROUTES in bot/src/config.ts; a bot test checks that they agree.
    function _route(uint256 id) internal pure returns (KuroiArb.Route memory) {
        if (id == 0) {
            return KuroiArb.Route(
                0x8121EE960066e4344A213F9aC7502395502aEe7a,
                500,
                10,
                0xEE8c0E9f1BFFb4Eb878d8f15f368A02a35481242,
                address(0)
            );
        }
        if (id == 1) {
            return KuroiArb.Route(
                0xAE8E0cf4A9ff696b5f6EC0B1339200EB4c09E422,
                500,
                10,
                0xd18B7EC58Cdf4876f6AFebd3Ed1730e4Ce10414b,
                address(0)
            );
        }
        if (id == 2) {
            return KuroiArb.Route(0xc9dE998e272d59a19CEA3783C8dd44f87A86405D, 500, 10, address(0), address(0));
        }
        if (id == 3) {
            return KuroiArb.Route(
                0xf3FB2ec6ffb2A24506769bfaA3aD9B1EeB7D41Eb,
                100,
                1,
                0xc845b2894dBddd03858fd2D643B4eF725fE0849d,
                0xa8ddb5Cd96b5222AFe198316E9A57CAA642850D5
            );
        }
        if (id == 4) {
            return KuroiArb.Route(
                0xf884c7631a7150F28c139a3A9f8B669258b5b285,
                100,
                1,
                0x8aD3c73F833d3F9A523aB01476625F269aEB7Cf0,
                0xc3FdBe3A68EE5dE461D30415a8165cf9Aefe1171
            );
        }
        if (id == 5) {
            return KuroiArb.Route(
                0xBb180c8B6D3eE0b4316B224C53B80dC4e354d24F,
                100,
                1,
                0x90A2a4c76b5D8c0bc892A69EA28Aa775a8f2dD48,
                0xE7E553Cd128F0011777323A0b44a7b96EA1CB540
            );
        }
        if (id == 6) {
            return KuroiArb.Route(
                0xF2F7Aa2d909Af0791CB32e1FAbaE84aa3fFd834a,
                100,
                1,
                0x909369940f22dC1c143aC78753A33f41597138B1,
                0xabec6AeAb037b77c09a2a99264F9C81a35B02649
            );
        }
        revert("unknown route id");
    }
}
