// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice Kuru Spot V2 order book (mainnet deployment of 15 October 2026).
/// @dev Trades settle against balances held in `IAccountCore`, NOT by ERC-20 transfer to or from the caller.
///      The older `placeAndExecuteMarketBuy(..., isMargin, isFillOrKill)` interface does not exist here.
interface IKuruOrderBook {
    struct SwapResult {
        uint128 amountInUsed;
        uint128 amountOut;
    }

    /// @param userId 0 means "the caller's own root account".
    /// @param isBuy true spends quote for base, false spends base for quote.
    function swap(uint40 userId, bool isBuy, uint128 amountIn, uint128 minAmountOut, uint64 deadline)
        external
        returns (SwapResult memory);

    /// @notice View simulation of `swap` for a given account, including that account's fee tier.
    function estimateSwap(uint40 userId, bool isBuy, uint128 amountIn) external view returns (SwapResult memory);

    /// @notice View simulation of `swap` at the default fee.
    function estimateSwap(bool isBuy, uint128 amountIn) external view returns (SwapResult memory);

    function bestBidAsk() external view returns (uint32 bid, uint32 ask);
    function baseToken() external view returns (address);
    function quoteToken() external view returns (address);
    function baseSizeMultiplier() external view returns (uint96);
}

interface IKuruAccountCore {
    function rootAccountIdOf(address owner) external view returns (uint40);
    function getBalance(uint40 accountId, address token) external view returns (uint256);
    function deposit(address rootOwner, address token, uint256 amount) external payable;
    function deposit(uint40 rootAccountId, address token, uint256 amount) external payable;
    function withdraw(uint40 rootAccountId, address token, uint256 amount, address recipient) external;
}

interface IKuruWithdrawalLimiter {
    function previewWithdrawal(address token, uint256 amount)
        external
        view
        returns (uint256 requiredUsd36, uint256 availableUsd36, bool withinLimit);
}
