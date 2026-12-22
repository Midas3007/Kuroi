// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20, IERC4626} from "./interfaces/IERC20.sol";
import {IKuruAccountCore, IKuruOrderBook} from "./interfaces/IKuru.sol";
import {IPoolManager, PoolKey, SwapParams} from "./interfaces/IUniswapV4.sol";

/// @title KuroiArb
/// @notice Atomic arbitrage between Kuru Spot V2 and Uniswap v4 on Monad, both directions, no capital needed.
/// @dev USDC (or base) is borrowed from the v4 PoolManager at zero fee, traded on both venues and repaid inside
///      one `unlock`. If the round trip does not clear `minProfit`, the whole transaction reverts.
///
///      Two keys. `owner` (cold) picks the routes, takes profits out and can replace or revoke the executor.
///      `executor` (hot, held by the bot) can only fire trades on routes the owner approved. A stolen executor
///      key cannot withdraw anything, add a route, or name a token or contract of its own.
contract KuroiArb {
    error Unauthorized();
    error Expired();
    error BadCall();
    error UnknownRoute();
    error Unprofitable();
    error TransferFailed();

    event ExecutorSet(address indexed executor);
    event RouteSet(uint256 indexed id, address indexed market, address base, address wrapper, uint24 fee);

    struct Route {
        /// @dev Kuru order book, quoted in USDC. address(0) marks an empty slot.
        address market;
        uint24 fee;
        int24 tickSpacing;
        /// @dev Token traded on Kuru. address(0) is native MON.
        address base;
        /// @dev ERC-4626 share token traded in the v4 pool, or address(0) when the pool trades `base`.
        address wrapper;
    }

    uint256 public constant MAX_ROUTES = 32;
    /// @dev First four bytes of a trade call. The rest is packed, see `fallback`.
    bytes4 public constant TRADE = 0xf5000001;

    address public immutable owner;
    IPoolManager public immutable poolManager;
    IKuruAccountCore public immutable accountCore;
    address public immutable usdc;

    // Monad charges a cold read per 128-slot page, not per slot. The executor (slot 0) and all routes
    // (slots 1-96) sit in one page, so checking the caller and loading a route costs a single cold read.
    address public executor;
    Route[MAX_ROUTES] internal _routes;

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    constructor(address _owner, address _executor, address _poolManager, address _accountCore, address _usdc) {
        owner = _owner;
        executor = _executor;
        poolManager = IPoolManager(_poolManager);
        accountCore = IKuruAccountCore(_accountCore);
        usdc = _usdc;
        _approve(_usdc, _accountCore, type(uint256).max);
        emit ExecutorSet(_executor);
    }

    receive() external payable {}

    // ─── Trading ────────────────────────────────────────────────────────────────────────────────────────

    /// @notice Packed trade call, 30 bytes:
    ///         [0:4] TRADE | [4] route id | [5] 1 = buy on Kuru first, 0 = buy on v4 first
    ///         [6:14] USDC in | [14:22] minimum USDC profit | [22:30] last valid block
    fallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != executor) revert Unauthorized();
        if (data.length != 30 || bytes4(data[0:4]) != TRADE) revert BadCall();
        if (block.number > uint64(bytes8(data[22:30]))) revert Expired();
        return poolManager.unlock(data[4:22]);
    }

    /// @dev Only reachable while this contract holds the PoolManager lock: v4 always calls back the address that
    ///      called `unlock`, and only `fallback` above does that.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert Unauthorized();
        Route memory r = _routes[uint8(data[0])];
        if (r.market == address(0)) revert UnknownRoute();
        uint256 amountIn = uint64(bytes8(data[2:10]));
        uint256 minProfit = uint64(bytes8(data[10:18]));
        uint256 profit = data[1] == 0x01 ? _kuruFirst(r, amountIn, minProfit) : _v4First(r, amountIn, minProfit);
        return abi.encode(profit);
    }

    /// @dev Borrow USDC, buy base on Kuru, sell it on v4. The profit lands here as USDC.
    function _kuruFirst(Route memory r, uint256 amountIn, uint256 minProfit) internal returns (uint256 profit) {
        poolManager.take(usdc, address(this), amountIn);
        accountCore.deposit(address(this), usdc, amountIn);
        uint40 account = accountCore.rootAccountIdOf(address(this));
        uint256 bought = IKuruOrderBook(r.market).swap(account, true, uint128(amountIn), 1, type(uint64).max).amountOut;

        uint256 toSell = bought;
        if (r.base == address(0)) {
            accountCore.withdraw(account, address(0), bought, address(this));
            poolManager.settle{value: bought}();
        } else if (r.wrapper == address(0)) {
            // Pay the pool straight out of Kuru, saving a transfer.
            poolManager.sync(r.base);
            accountCore.withdraw(account, r.base, bought, address(poolManager));
            toSell = poolManager.settle();
        } else {
            accountCore.withdraw(account, r.base, bought, address(this));
            poolManager.sync(r.wrapper);
            IERC4626(r.wrapper).deposit(bought, address(poolManager));
            toSell = poolManager.settle();
        }

        uint256 received = _swapV4(r, false, toSell);
        if (received < amountIn + minProfit) revert Unprofitable();
        profit = received - amountIn;
        if (profit > 0) poolManager.take(usdc, address(this), profit);
    }

    /// @dev Buy base on v4 on credit, sell it on Kuru, repay v4 in USDC straight out of Kuru.
    ///      The profit stays in this contract's Kuru balance; see `withdrawKuru`.
    function _v4First(Route memory r, uint256 amountIn, uint256 minProfit) internal returns (uint256 profit) {
        uint256 bought = _swapV4(r, true, amountIn);
        if (r.wrapper == address(0)) {
            poolManager.take(r.base, address(this), bought);
        } else {
            poolManager.take(r.wrapper, address(this), bought);
            IERC4626(r.wrapper).redeem(bought, address(this), address(this));
            // Rebasing stock tokens can arrive a wei short of what `redeem` reports.
            bought = IERC20(r.base).balanceOf(address(this));
        }
        accountCore.deposit{value: r.base == address(0) ? bought : 0}(address(this), r.base, bought);

        uint40 account = accountCore.rootAccountIdOf(address(this));
        uint256 received = IKuruOrderBook(r.market).swap(account, false, uint128(bought), 1, type(uint64).max).amountOut;
        if (received < amountIn + minProfit) revert Unprofitable();
        profit = received - amountIn;

        poolManager.sync(usdc);
        accountCore.withdraw(account, usdc, amountIn, address(poolManager));
        poolManager.settle();
    }

    /// @param buyBase true spends `amount` USDC, false spends `amount` of the pool's base token.
    /// @return out What the pool owes us in the other token.
    function _swapV4(Route memory r, bool buyBase, uint256 amount) internal returns (uint256 out) {
        address other = r.wrapper == address(0) ? r.base : r.wrapper;
        bool usdcIs0 = usdc < other;
        PoolKey memory key = PoolKey({
            currency0: usdcIs0 ? usdc : other,
            currency1: usdcIs0 ? other : usdc,
            fee: r.fee,
            tickSpacing: r.tickSpacing,
            hooks: address(0)
        });
        bool zeroForOne = buyBase == usdcIs0;
        // No price limit: the profit check covers the whole round trip.
        uint160 limit = zeroForOne ? 4295128740 : 1461446703485210103287273052203988822378723970341;
        int256 delta = poolManager.swap(key, SwapParams(zeroForOne, -int256(amount), limit), "");
        out = uint256(uint128(zeroForOne ? int128(delta) : int128(delta >> 128)));
    }

    // ─── Owner ──────────────────────────────────────────────────────────────────────────────────────────

    /// @notice Replace the trading key. address(0) stops all trading at once.
    function setExecutor(address _executor) external onlyOwner {
        executor = _executor;
        emit ExecutorSet(_executor);
    }

    /// @notice Add or change a route. The approvals it needs are set here, so trades never pay for them.
    function setRoute(uint256 id, Route calldata r) external onlyOwner {
        if (r.market == address(0) || IKuruOrderBook(r.market).baseToken() != r.base) revert BadCall();
        if (IKuruOrderBook(r.market).quoteToken() != usdc) revert BadCall();
        if (r.wrapper != address(0)) {
            if (IERC4626(r.wrapper).asset() != r.base) revert BadCall();
            _approve(r.base, r.wrapper, type(uint256).max);
        }
        if (r.base != address(0)) _approve(r.base, address(accountCore), type(uint256).max);
        _routes[id] = r;
        emit RouteSet(id, r.market, r.base, r.wrapper, r.fee);
    }

    /// @notice Disable a route and drop the wrapper's approval.
    function clearRoute(uint256 id) external onlyOwner {
        Route memory r = _routes[id];
        if (r.wrapper != address(0)) _approve(r.base, r.wrapper, 0);
        delete _routes[id];
        emit RouteSet(id, address(0), address(0), address(0), 0);
    }

    /// @notice Send this contract's balance of `token` to the owner. address(0) is native MON.
    function sweep(address token) external onlyOwner {
        if (token == address(0)) {
            (bool sent,) = owner.call{value: address(this).balance}("");
            if (!sent) revert TransferFailed();
        } else {
            _call(token, abi.encodeCall(IERC20.transfer, (owner, IERC20(token).balanceOf(address(this)))));
        }
    }

    /// @notice Send part of this contract's Kuru balance to the owner. Kuru's own withdrawal limits apply.
    function withdrawKuru(address token, uint256 amount) external onlyOwner {
        accountCore.withdraw(accountCore.rootAccountIdOf(address(this)), token, amount, owner);
    }

    function routes(uint256 id) external view returns (Route memory) {
        return _routes[id];
    }

    function _approve(address token, address spender, uint256 amount) internal {
        _call(token, abi.encodeCall(IERC20.approve, (spender, amount)));
    }

    /// @dev Accepts tokens that return nothing as well as tokens that return a bool.
    function _call(address token, bytes memory data) internal {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
