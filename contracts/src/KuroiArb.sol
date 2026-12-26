// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20, IERC4626, IWMON} from "./interfaces/IERC20.sol";
import {IKuruAccountCore, IKuruOrderBook} from "./interfaces/IKuru.sol";
import {IAavePool, IMorpho, MarketParams} from "./interfaces/ILending.sol";
import {IUniswapV3Pool} from "./interfaces/IUniswapV3.sol";
import {IPoolManager, PoolKey, SwapParams} from "./interfaces/IUniswapV4.sol";

/// @title KuroiArb
/// @notice Three strategies on Monad, all atomic and none needing capital:
///         1. Kuru Spot V2 against Uniswap v4, both directions.
///         2. A signed quote from an approved router against Kuru or v4.
///         3. Aave v3 and Morpho Blue liquidations, selling the collateral on the spot.
/// @dev Money is borrowed from the v4 PoolManager at zero fee and repaid inside one `unlock`. If the trade does not
///      clear `minProfit`, the whole transaction reverts.
///
///      Profit can only ever leave to `payee`, fixed at deployment: the owner's wallet, or a KuroiSplit that shares it.
///
///      Two keys. `owner` (cold) picks the routes and routers and can replace or revoke the
///      executor. `executor` (hot, held by the bot) can only fire trades. A stolen executor key cannot withdraw what
///      is held here: every step spends only what the step before it produced, and the first spends borrowed money
///      that must be paid back. It could still waste its own gas, or fire trades that hand future profit to someone
///      else, so revoke it at once if it leaks.
///
///      The same trades can also bid for the top of the block in FastLane's auction, see `fastLaneCall`. A bid is paid
///      out of what its own trade earned, so it needs no money up front and a losing one costs only gas.
contract KuroiArb {
    error Unauthorized();
    error Expired();
    error BadCall();
    error UnknownRoute();
    error Unprofitable();
    error TransferFailed();

    /// @notice Every successful trade logs what it kept, so the bot can book results from receipts.
    event Profit(address indexed token, uint256 amount);
    /// @notice A won auction: `sold` of the trade's profit in `token` went to pay `bid` MON. Follows a `Profit`.
    event Bid(address indexed token, uint256 sold, uint256 bid);
    event ExecutorSet(address indexed executor);
    event RouterSet(address indexed router, bool allowed);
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
    bytes4 public constant PLAN = 0xf5000002;

    // What a plan does with the borrowed money before the hops.
    uint8 internal constant KIND_SWAP = 0;
    uint8 internal constant KIND_AAVE = 1;
    uint8 internal constant KIND_MORPHO = 2;
    /// @dev The same without holding the v4 lock: v4 hops are off, but a router may go through v4 itself.
    uint8 internal constant KIND_MORPHO_DIRECT = 3;
    /// @dev Not a plan: sells part of a profit to pay for a bid. Only `fastLaneCall` may start it.
    uint8 internal constant KIND_SELL = 4;

    // Hop types. Each hop is: type (1) | token out (20) | the fields listed here.
    uint8 internal constant HOP_V4 = 0; // fee (3) | tick spacing (3)
    uint8 internal constant HOP_KURU = 1; // market (20)
    uint8 internal constant HOP_ROUTER = 2; // router (20) | length (2) | calldata
    uint8 internal constant HOP_CURVE = 3; // pool (20) | coin in (1) | coin out (1)
    uint8 internal constant HOP_WMON = 4; // nothing: wraps or unwraps MON
    uint8 internal constant HOP_VAULT = 5; // nothing: token out is the ERC-4626 vault, or the vault's asset
    uint8 internal constant HOP_V3 = 6; // pool (20)
    uint8 internal constant HOP_SPLIT = 7; // share in bps (2) | length (2) | hops that spend that share

    address public immutable owner;
    /// @notice Where all profit goes. Neither key can change it.
    address public immutable payee;
    IPoolManager public immutable poolManager;
    IKuruAccountCore public immutable accountCore;
    address public immutable usdc;
    address public immutable wmon;
    IAavePool public immutable aave;
    IMorpho public immutable morpho;
    /// @notice FastLane's auction contract.
    address public immutable fastLane;

    struct Config {
        address owner;
        address executor;
        address payee;
        address poolManager;
        address accountCore;
        address usdc;
        address wmon;
        address aave;
        address morpho;
        address fastLane;
    }

    // Monad charges a cold read per 128-slot page, not per slot. The executor (slot 0) and all routes
    // (slots 1-96) sit in one page, so checking the caller and loading a route costs a single cold read.
    address public executor;
    Route[MAX_ROUTES] internal _routes;
    /// @notice Contracts a plan may call with calldata made off-chain, such as an aggregator's router.
    mapping(address => bool) public isRouter;

    modifier eitherKey() {
        if (msg.sender != owner && msg.sender != executor) revert Unauthorized();
        _;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    /// @dev Routes and routers are set here so that the hot key can deploy while `owner` stays offline.
    constructor(Config memory c, Route[] memory initialRoutes, address[] memory routers) {
        if (c.owner == address(0) || c.owner == c.executor) revert Unauthorized();
        if (c.payee == address(0) || c.payee == c.executor) revert Unauthorized();
        owner = c.owner;
        payee = c.payee;
        executor = c.executor;
        poolManager = IPoolManager(c.poolManager);
        accountCore = IKuruAccountCore(c.accountCore);
        usdc = c.usdc;
        wmon = c.wmon;
        aave = IAavePool(c.aave);
        morpho = IMorpho(c.morpho);
        fastLane = c.fastLane;
        _approve(c.usdc, c.accountCore, type(uint256).max);
        emit ExecutorSet(c.executor);
        for (uint256 i; i < initialRoutes.length; ++i) {
            _setRoute(i, initialRoutes[i], c.usdc, c.accountCore);
        }
        for (uint256 i; i < routers.length; ++i) {
            isRouter[routers[i]] = true;
            emit RouterSet(routers[i], true);
        }
    }

    receive() external payable {}

    // ─── Trading ────────────────────────────────────────────────────────────────────────────────────────

    /// @notice Two packed calls.
    ///
    ///         A Kuru/v4 trade on a saved route, 30 bytes:
    ///         [0:4] TRADE | [4] route id | [5] 1 = buy on Kuru first, 0 = buy on v4 first
    ///         [6:14] USDC in | [14:22] minimum USDC profit | [22:30] last valid block
    ///
    ///         A plan, any length:
    ///         [0:4] PLAN | [4:12] last valid block | [12] kind | [13:33] token | [33:49] amount borrowed
    ///         [49:65] minimum profit in token | then by kind:
    ///         swap:   hops
    ///         Aave:   collateral (20) | user (20) | hops
    ///         Morpho: market id (32) | borrower (20) | collateral to seize (16) | shares to repay (32) | hops
    fallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != executor) revert Unauthorized();
        return _run(data);
    }

    /// @notice Called by FastLane's auction when it is our bid's turn. Runs one of the two calls above, sells some of the
    ///         profit for MON and pays the bid. If anything fails the auction undoes all of it and moves on to the next bid.
    /// @param sender Who sent the bid. FastLane passes this on truthfully.
    /// @param bid    MON to pay.
    /// @param data   [0:16] how much of the profit to sell | [16:18] length of the hops | hops | the call
    function fastLaneCall(address sender, uint256 bid, bytes calldata data)
        external
        payable
        returns (bool, bytes memory ret)
    {
        if (msg.sender != fastLane || sender != executor) revert Unauthorized();
        uint256 sold = uint128(bytes16(data[0:16]));
        uint256 end = 18 + uint16(bytes2(data[16:18]));
        bytes calldata call = data[end:];
        ret = _run(call);
        // What was here before belongs to the payee, so neither the sale nor the bid may use more than this trade made.
        if (sold > abi.decode(ret, (uint256))) revert Unprofitable();

        address token = usdc;
        if (bytes4(call[0:4]) == PLAN) {
            token = address(bytes20(call[13:33]));
        }
        // Buying on v4 first leaves the profit in our Kuru account.
        else if (call[5] != 0x01) {
            accountCore.withdraw(accountCore.rootAccountIdOf(address(this)), usdc, sold, address(this));
        }
        uint256 got = sold;
        if (token != address(0)) {
            uint256 before = address(this).balance;
            poolManager.unlock(abi.encodePacked(KIND_SELL, token, uint128(sold), data[18:end]));
            got = address(this).balance - before;
        }
        if (got < bid) revert Unprofitable();
        emit Bid(token, sold, bid);
        if (token != address(0) && got > bid) emit Profit(address(0), got - bid);
        (bool sent,) = msg.sender.call{value: bid}("");
        if (!sent) revert TransferFailed();
        return (true, ret);
    }

    function _run(bytes calldata data) internal returns (bytes memory) {
        if (data.length == 30 && bytes4(data[0:4]) == TRADE) {
            if (block.number > uint64(bytes8(data[22:30]))) revert Expired();
            return poolManager.unlock(data[4:22]);
        }
        if (data.length < 65 || bytes4(data[0:4]) != PLAN) revert BadCall();
        if (block.number > uint64(bytes8(data[4:12]))) revert Expired();
        uint8 kind = uint8(data[12]);
        if (kind == KIND_SELL) revert BadCall();
        if (kind == KIND_MORPHO_DIRECT) return abi.encode(_plan(data[12:]));
        return poolManager.unlock(data[12:]);
    }

    /// @dev Only reachable while this contract holds the PoolManager lock: v4 always calls back the address that
    ///      called `unlock`, and only the two functions above do that.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert Unauthorized();
        // Nothing else is ever this short: the fixed part of a plan is 53 bytes, and that of a sale 37.
        if (data.length != 18) {
            if (uint8(data[0]) != KIND_SELL) return abi.encode(_plan(data));
            _hops(data[37:], address(bytes20(data[1:21])), uint128(bytes16(data[21:37])));
            return "";
        }
        Route memory r = _routes[uint8(data[0])];
        if (r.market == address(0)) revert UnknownRoute();
        uint256 amountIn = uint64(bytes8(data[2:10]));
        uint256 minProfit = uint64(bytes8(data[10:18]));
        uint256 profit = data[1] == 0x01 ? _kuruFirst(r, amountIn, minProfit) : _v4First(r, amountIn, minProfit);
        emit Profit(usdc, profit);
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

    // ─── Plans ──────────────────────────────────────────────────────────────────────────────────────────

    /// @dev Profit is measured on the contract's own balance of `token`, after the loan is repaid.
    function _plan(bytes calldata p) internal returns (uint256 profit) {
        uint8 kind = uint8(p[0]);
        address token = address(bytes20(p[1:21]));
        uint256 amount = uint128(bytes16(p[21:37]));
        uint256 minProfit = uint128(bytes16(p[37:53]));
        uint256 before = _balance(token);
        if (amount > 0) poolManager.take(token, address(this), amount);

        if (kind == KIND_SWAP) {
            _hops(p[53:], token, amount);
        } else if (kind == KIND_AAVE) {
            _aave(token, amount, p[53:]);
        } else if (kind == KIND_MORPHO || kind == KIND_MORPHO_DIRECT) {
            _morpho(token, p[53:]);
        } else {
            revert BadCall();
        }

        if (amount > 0) _pay(token, amount);
        uint256 afterwards = _balance(token);
        if (afterwards < before + minProfit) revert Unprofitable();
        profit = afterwards - before;
        emit Profit(token, profit);
    }

    function _aave(address debt, uint256 amount, bytes calldata p) internal {
        address collateral = address(bytes20(p[0:20]));
        uint256 held = _balance(collateral);
        _approve(debt, address(aave), amount);
        aave.liquidationCall(collateral, debt, address(bytes20(p[20:40])), amount, false);
        // Aave takes less than `amount` when the loan is smaller.
        _approve(debt, address(aave), 0);
        // Nothing to sell when the collateral is the debt token itself.
        if (collateral != debt) _hops(p[40:], collateral, _balance(collateral) - held);
    }

    function _morpho(address loan, bytes calldata p) internal {
        MarketParams memory m = morpho.idToMarketParams(bytes32(p[0:32]));
        if (m.loanToken != loan) revert BadCall();
        bytes memory data = abi.encodePacked(loan, m.collateralToken, _balance(m.collateralToken), p[100:]);
        morpho.liquidate(m, address(bytes20(p[32:52])), uint128(bytes16(p[52:68])), uint256(bytes32(p[68:100])), data);
    }

    /// @dev Morpho hands over the collateral first and collects the debt after this returns. It only ever calls back
    ///      the address that called `liquidate`, and only `_morpho` does that.
    function onMorphoLiquidate(uint256 repaid, bytes calldata data) external {
        if (msg.sender != address(morpho)) revert Unauthorized();
        address collateral = address(bytes20(data[20:40]));
        _hops(data[72:], collateral, _balance(collateral) - uint256(bytes32(data[40:72])));
        _approve(address(bytes20(data[0:20])), address(morpho), repaid);
    }

    /// @dev Runs a chain of swaps, each spending exactly what the previous one produced.
    function _hops(bytes calldata h, address token, uint256 amount) internal {
        uint256 i;
        while (i < h.length) {
            uint8 kind = uint8(h[i]);
            address next = address(bytes20(h[i + 1:i + 21]));
            i += 21;
            if (kind == HOP_SPLIT) {
                // Sell part of what we hold along another path, then carry on here with the rest.
                uint256 part = (amount * uint16(bytes2(h[i:i + 2]))) / 10_000;
                uint256 end = i + 4 + uint16(bytes2(h[i + 2:i + 4]));
                _hops(h[i + 4:end], token, part);
                amount -= part;
                i = end;
                continue;
            }
            if (kind == HOP_V4) {
                amount = _hopV4(token, next, uint24(bytes3(h[i:i + 3])), int24(uint24(bytes3(h[i + 3:i + 6]))), amount);
                i += 6;
            } else if (kind == HOP_KURU) {
                amount = _hopKuru(address(bytes20(h[i:i + 20])), token, next, amount);
                i += 20;
            } else if (kind == HOP_WMON) {
                if (token == address(0) && next == wmon) IWMON(wmon).deposit{value: amount}();
                else if (token == wmon && next == address(0)) IWMON(wmon).withdraw(amount);
                else revert BadCall();
            } else {
                uint256 held = _balance(next);
                if (kind == HOP_ROUTER) {
                    uint256 end = i + 22 + uint16(bytes2(h[i + 20:i + 22]));
                    address router = address(bytes20(h[i:i + 20]));
                    if (!isRouter[router]) revert BadCall();
                    _spend(router, token, amount, h[i + 22:end]);
                    i = end;
                } else if (kind == HOP_CURVE) {
                    bytes memory data = abi.encodeWithSignature(
                        "exchange(int128,int128,uint256,uint256)",
                        int128(uint128(uint8(h[i + 20]))),
                        int128(uint128(uint8(h[i + 21]))),
                        amount,
                        0
                    );
                    _spend(address(bytes20(h[i:i + 20])), token, amount, data);
                    i += 22;
                } else if (kind == HOP_V3) {
                    _hopV3(address(bytes20(h[i:i + 20])), token, next, amount);
                    i += 20;
                } else if (kind == HOP_VAULT) {
                    _hopVault(token, next, amount);
                } else {
                    revert BadCall();
                }
                amount = _balance(next) - held;
            }
            token = next;
        }
    }

    function _hopV4(address token, address next, uint24 fee, int24 tickSpacing, uint256 amount)
        internal
        returns (uint256 out)
    {
        bool zeroForOne = token < next;
        PoolKey memory key = PoolKey(zeroForOne ? token : next, zeroForOne ? next : token, fee, tickSpacing, address(0));
        uint160 limit = zeroForOne ? 4295128740 : 1461446703485210103287273052203988822378723970341;
        int256 delta = poolManager.swap(key, SwapParams(zeroForOne, -int256(amount), limit), "");
        // The pool can run out of liquidity before taking everything, so pay what it asks for.
        _pay(token, uint256(-int256(zeroForOne ? int128(delta >> 128) : int128(delta))));
        out = uint256(uint128(zeroForOne ? int128(delta) : int128(delta >> 128)));
        poolManager.take(next, address(this), out);
    }

    /// @dev Counts what reached our Kuru account rather than what `market` says, so a made-up market address cannot
    ///      be used to pull out profit that was already there.
    function _hopKuru(address market, address token, address next, uint256 amount) internal returns (uint256 out) {
        accountCore.deposit{value: token == address(0) ? amount : 0}(address(this), token, amount);
        uint40 account = accountCore.rootAccountIdOf(address(this));
        uint256 held = accountCore.getBalance(account, next);
        IKuruOrderBook(market).swap(account, token == usdc, uint128(amount), 1, type(uint64).max);
        out = accountCore.getBalance(account, next) - held;
        accountCore.withdraw(account, next, out, address(this));
    }

    function _hopV3(address pool, address token, address next, uint256 amount) internal {
        // Lets this pool, once, collect up to `amount` of `token`.
        assembly {
            tstore(0, pool)
            tstore(1, amount)
        }
        bool zeroForOne = token < next;
        uint160 limit = zeroForOne ? 4295128740 : 1461446703485210103287273052203988822378723970341;
        IUniswapV3Pool(pool).swap(address(this), zeroForOne, int256(amount), limit, abi.encode(token));
        assembly {
            tstore(0, 0)
        }
    }

    function uniswapV3SwapCallback(int256 amount0, int256 amount1, bytes calldata data) external {
        _payV3(amount0, amount1, data);
    }

    function pancakeV3SwapCallback(int256 amount0, int256 amount1, bytes calldata data) external {
        _payV3(amount0, amount1, data);
    }

    function _payV3(int256 amount0, int256 amount1, bytes calldata data) internal {
        address pool;
        uint256 allowed;
        assembly {
            pool := tload(0)
            allowed := tload(1)
            tstore(0, 0)
        }
        uint256 owed = uint256(amount0 > 0 ? amount0 : amount1);
        if (msg.sender != pool || owed > allowed) revert Unauthorized();
        _call(abi.decode(data, (address)), abi.encodeCall(IERC20.transfer, (pool, owed)));
    }

    /// @dev Relies on the approval `setRoute` gave the vault, so only vaults the owner chose can be entered.
    function _hopVault(address token, address next, uint256 amount) internal {
        // Exactly one side is the vault. `asset()` on a plain token reverts or returns nothing.
        (bool ok, bytes memory ret) = next.staticcall(abi.encodeCall(IERC4626.asset, ()));
        if (ok && ret.length == 32 && abi.decode(ret, (address)) == token) {
            IERC4626(next).deposit(amount, address(this));
        } else {
            IERC4626(token).redeem(amount, address(this), address(this));
        }
    }

    /// @dev Lets `target` take exactly `amount` of `token` for the length of one call.
    function _spend(address target, address token, uint256 amount, bytes memory data) internal {
        if (token != address(0)) _approve(token, target, amount);
        (bool ok, bytes memory ret) = target.call{value: token == address(0) ? amount : 0}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        if (token != address(0)) _approve(token, target, 0);
    }

    function _pay(address token, uint256 amount) internal {
        if (token == address(0)) {
            poolManager.settle{value: amount}();
        } else {
            poolManager.sync(token);
            _call(token, abi.encodeCall(IERC20.transfer, (address(poolManager), amount)));
            poolManager.settle();
        }
    }

    function _balance(address token) internal view returns (uint256) {
        return token == address(0) ? address(this).balance : IERC20(token).balanceOf(address(this));
    }

    // ─── Owner ──────────────────────────────────────────────────────────────────────────────────────────

    /// @notice Replace the trading key. address(0) stops all trading at once.
    function setExecutor(address _executor) external onlyOwner {
        executor = _executor;
        emit ExecutorSet(_executor);
    }

    /// @notice Add or change a route. The approvals it needs are set here, so trades never pay for them.
    function setRoute(uint256 id, Route calldata r) external onlyOwner {
        _setRoute(id, r, usdc, address(accountCore));
    }

    /// @notice Allow or stop plans calling `router`. Never allow a token, or anything that can move our approvals.
    function setRouter(address router, bool allowed) external onlyOwner {
        isRouter[router] = allowed;
        emit RouterSet(router, allowed);
    }

    function _setRoute(uint256 id, Route memory r, address _usdc, address _accountCore) internal {
        if (r.market == address(0) || IKuruOrderBook(r.market).baseToken() != r.base) revert BadCall();
        if (IKuruOrderBook(r.market).quoteToken() != _usdc) revert BadCall();
        if (r.wrapper != address(0)) {
            if (IERC4626(r.wrapper).asset() != r.base) revert BadCall();
            _approve(r.base, r.wrapper, type(uint256).max);
        }
        if (r.base != address(0)) _approve(r.base, _accountCore, type(uint256).max);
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

    /// @notice Send this contract's balance of `token` to the payee. address(0) is native MON.
    /// @dev    Either key may ask, because the money can only go to the payee.
    function sweep(address token) external eitherKey {
        if (token == address(0)) {
            (bool sent,) = payee.call{value: address(this).balance}("");
            if (!sent) revert TransferFailed();
        } else {
            _call(token, abi.encodeCall(IERC20.transfer, (payee, IERC20(token).balanceOf(address(this)))));
        }
    }

    /// @notice Send part of this contract's Kuru balance to the payee. Kuru's own withdrawal limits apply.
    function withdrawKuru(address token, uint256 amount) external eitherKey {
        accountCore.withdraw(accountCore.rootAccountIdOf(address(this)), token, amount, payee);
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
