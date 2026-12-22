// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @dev Also the interface of PancakeSwap v3 pools, which only name their callback differently.
interface IUniswapV3Pool {
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 limit, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1);
}
