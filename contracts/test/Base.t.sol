// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {KuroiArb} from "../src/KuroiArb.sol";
import {GapLens} from "../src/lens/GapLens.sol";
import {IERC20} from "../src/interfaces/IERC20.sol";
import {IKuruAccountCore} from "../src/interfaces/IKuru.sol";
import {IV4Quoter, PoolKey} from "../src/interfaces/IUniswapV4.sol";

/// @dev Shared setup for tests that run against real Monad state at a past block.
abstract contract ForkBase is Test {
    address constant USDC = 0x754704Bc059F8C67012fEd69BC8A327a5aafb603;
    address constant POOL_MANAGER = 0x188d586Ddcf52439676Ca21A244753fA19F9Ea8e;
    address constant ACCOUNT_CORE = 0x264123a9B96Cc1193944cC25C188f1bD3dFa670e;
    address constant WMON = 0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A;
    address constant AAVE = 0x80F00661b13CC5F6ccd3885bE7b4C9c67545D585;
    address constant MORPHO = 0xD5D960E8C380B724a48AC59E2DfF1b2CB4a1eAee;
    address constant FASTLANE = 0xD32EdF6642D917DbBE7B8BF8e5d6F5df6a9FFF58;
    IV4Quoter constant QUOTER = IV4Quoter(0xa222Dd357A9076d1091Ed6Aa2e16C9742dD26891);

    uint256 constant WETH = 0;
    uint256 constant CBBTC = 1;
    uint256 constant MON = 2;
    uint256 constant NVDAX = 3;
    uint256 constant ANTX = 4;

    address owner = makeAddr("owner");
    address executor = makeAddr("executor");
    address payee = makeAddr("payee");
    /// @dev Approved as a router. Tests put code here.
    address router = makeAddr("router");
    KuroiArb arb;
    GapLens lens;

    function _fork(uint256 blockNumber) internal {
        vm.createSelectFork(vm.envOr("MONAD_RPC_URL", string("https://rpc-mainnet.monadinfra.com")), blockNumber);
        _deploy();
    }

    /// @dev State just before the given transaction, inside its block.
    function _forkAt(bytes32 txHash) internal {
        vm.createSelectFork(vm.envOr("MONAD_RPC_URL", string("https://rpc-mainnet.monadinfra.com")), txHash);
        _deploy();
    }

    function _deploy() private {
        lens = new GapLens();
        KuroiArb.Route[] memory rs = new KuroiArb.Route[](5);
        for (uint256 i; i < 5; ++i) {
            rs[i] = route(i);
        }
        address[] memory routers = new address[](1);
        routers[0] = address(router);
        // As in production, the hot key deploys and the owner only appears as an address.
        vm.prank(executor);
        arb = new KuroiArb(
            KuroiArb.Config(owner, executor, payee, POOL_MANAGER, ACCOUNT_CORE, USDC, WMON, AAVE, MORPHO, FASTLANE),
            rs,
            routers
        );
    }

    function route(uint256 id) internal pure returns (KuroiArb.Route memory) {
        if (id == WETH) {
            return KuroiArb.Route(
                0x8121EE960066e4344A213F9aC7502395502aEe7a,
                500,
                10,
                0xEE8c0E9f1BFFb4Eb878d8f15f368A02a35481242,
                address(0)
            );
        }
        if (id == CBBTC) {
            return KuroiArb.Route(
                0xAE8E0cf4A9ff696b5f6EC0B1339200EB4c09E422,
                500,
                10,
                0xd18B7EC58Cdf4876f6AFebd3Ed1730e4Ce10414b,
                address(0)
            );
        }
        if (id == MON) {
            return KuroiArb.Route(0xc9dE998e272d59a19CEA3783C8dd44f87A86405D, 500, 10, address(0), address(0));
        }
        if (id == NVDAX) {
            return KuroiArb.Route(
                0xf3FB2ec6ffb2A24506769bfaA3aD9B1EeB7D41Eb,
                100,
                1,
                0xc845b2894dBddd03858fd2D643B4eF725fE0849d,
                0xa8ddb5Cd96b5222AFe198316E9A57CAA642850D5
            );
        }
        return KuroiArb.Route(
            0xF2F7Aa2d909Af0791CB32e1FAbaE84aa3fFd834a,
            100,
            1,
            0x909369940f22dC1c143aC78753A33f41597138B1,
            0xabec6AeAb037b77c09a2a99264F9C81a35B02649
        );
    }

    function lensRoute(uint256 id) internal pure returns (GapLens.Route memory r) {
        KuroiArb.Route memory a = route(id);
        address other = a.wrapper == address(0) ? a.base : a.wrapper;
        bool usdcIs0 = USDC < other;
        r = GapLens.Route({
            market: a.market,
            key: PoolKey(usdcIs0 ? USDC : other, usdcIs0 ? other : USDC, a.fee, a.tickSpacing, address(0)),
            quoteIsC0: usdcIs0,
            wrapper: a.wrapper
        });
    }

    function best(uint256 id, bool kuruFirst) internal returns (GapLens.Side memory) {
        GapLens.Route[] memory rs = new GapLens.Route[](1);
        rs[0] = lensRoute(id);
        (,, GapLens.RouteResult[] memory out) = lens.scan(rs, QUOTER, 25e6, 100_000e6, 6);
        return out[0].sides[kuruFirst ? 0 : 1];
    }

    function pack(uint256 id, bool kuruFirst, uint256 amountIn, uint256 minProfit, uint256 deadline)
        internal
        view
        returns (bytes memory)
    {
        return abi.encodePacked(
            arb.TRADE(),
            uint8(id),
            kuruFirst ? uint8(1) : uint8(0),
            uint64(amountIn),
            uint64(minProfit),
            uint64(deadline)
        );
    }

    function fire(bytes memory data) internal returns (bool ok, bytes memory ret) {
        vm.prank(executor);
        (ok, ret) = address(arb).call(data);
    }

    function kuruUsdc() internal view returns (uint256) {
        IKuruAccountCore core = IKuruAccountCore(ACCOUNT_CORE);
        return core.getBalance(core.rootAccountIdOf(address(arb)), USDC);
    }

    /// @dev Everything the contract owns in USDC, whichever side of the trade it ended up on.
    function wealth() internal view returns (uint256) {
        return IERC20(USDC).balanceOf(address(arb)) + kuruUsdc();
    }
}
