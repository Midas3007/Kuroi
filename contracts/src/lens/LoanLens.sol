// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

interface IPool {
    function getUserAccountData(address user)
        external
        view
        returns (uint256, uint256 totalDebtBase, uint256, uint256, uint256, uint256 healthFactor);
    function getReservesList() external view returns (address[] memory);
    function ADDRESSES_PROVIDER() external view returns (IProvider);
}

interface IProvider {
    function getPriceOracle() external view returns (IOracle);
    function getPoolDataProvider() external view returns (IDataProvider);
}

interface IOracle {
    function getAssetPrice(address asset) external view returns (uint256);
}

interface IDataProvider {
    function getUserReserveData(address asset, address user)
        external
        view
        returns (
            uint256 aToken,
            uint256 stableDebt,
            uint256 debt,
            uint256,
            uint256,
            uint256,
            uint256,
            uint40,
            bool used
        );
}

interface IDecimals {
    function decimals() external view returns (uint8);
}

interface IMorphoView {
    function idToMarketParams(bytes32 id)
        external
        view
        returns (address loan, address collateral, address oracle, address irm, uint256 lltv);
    function market(bytes32 id)
        external
        view
        returns (uint128, uint128, uint128 borrowAssets, uint128 borrowShares, uint128, uint128);
    function position(bytes32 id, address user)
        external
        view
        returns (uint256, uint128 borrowShares, uint128 collateral);
}

interface IMorphoOracle {
    function price() external view returns (uint256);
}

/// @notice Read-only view of who can be liquidated. It holds nothing and can change nothing. The bot runs it inside an
///         `eth_call`, and in live mode puts it on chain so that its code need not be sent with every request.
/// @dev Lists come tightly packed, because the bot sends them every few blocks and its host charges for traffic.
contract LoanLens {
    struct Holding {
        address asset;
        uint256 collateral;
        uint256 debt;
        /// @dev USD, 8 decimals, from Aave's own oracle.
        uint256 price;
        uint8 decimals;
    }

    struct Loan {
        /// @dev 1e18 = the liquidation line. type(uint256).max when it cannot be read.
        uint256 health;
        uint256 collateral;
        uint256 debt;
        uint128 borrowShares;
    }

    /// @param users Addresses of 20 bytes each, back to back.
    function aaveHealth(IPool pool, bytes calldata users)
        external
        view
        returns (uint256 blockNumber, uint256[] memory health, uint256[] memory debtBase)
    {
        blockNumber = block.number;
        uint256 n = users.length / 20;
        health = new uint256[](n);
        debtBase = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            (, debtBase[i],,,, health[i]) = pool.getUserAccountData(address(bytes20(users[i * 20:])));
        }
    }

    /// @notice Everything one borrower holds and owes, skipping empty reserves.
    function aaveHoldings(IPool pool, address user) external view returns (Holding[] memory out) {
        address[] memory list = pool.getReservesList();
        IProvider provider = pool.ADDRESSES_PROVIDER();
        IOracle oracle = provider.getPriceOracle();
        IDataProvider data = provider.getPoolDataProvider();
        out = new Holding[](list.length);
        uint256 n;
        for (uint256 i; i < list.length; ++i) {
            (uint256 supplied,, uint256 debt,,,,,, bool used) = data.getUserReserveData(list[i], user);
            uint256 collateral = used ? supplied : 0;
            if (collateral == 0 && debt == 0) continue;
            out[n++] = Holding(list[i], collateral, debt, oracle.getAssetPrice(list[i]), IDecimals(list[i]).decimals());
        }
        assembly {
            mstore(out, n)
        }
    }

    /// @param loans 22 bytes each, back to back: the position of the market in `ids` (2 bytes), then the borrower.
    function morphoLoans(IMorphoView morpho, bytes32[] calldata ids, bytes calldata loans)
        external
        view
        returns (uint256 blockNumber, Loan[] memory out)
    {
        blockNumber = block.number;
        out = new Loan[](loans.length / 22);
        for (uint256 i; i < out.length; ++i) {
            bytes calldata l = loans[i * 22:];
            out[i] = _loan(morpho, ids[uint16(bytes2(l))], address(bytes20(l[2:])));
        }
    }

    function _loan(IMorphoView morpho, bytes32 id, address user) internal view returns (Loan memory l) {
        (,, address oracle,, uint256 lltv) = morpho.idToMarketParams(id);
        (,, uint128 totalAssets, uint128 totalShares,,) = morpho.market(id);
        (, uint128 shares, uint128 collateral) = morpho.position(id, user);
        l.collateral = collateral;
        l.borrowShares = shares;
        l.health = type(uint256).max;
        if (shares == 0) return l;
        // Same rounding as Morpho: shares carry 1e6 virtual shares and one virtual asset.
        l.debt = (uint256(shares) * (uint256(totalAssets) + 1)) / (uint256(totalShares) + 1e6) + 1;
        try IMorphoOracle(oracle).price() returns (uint256 price) {
            l.health = (((uint256(collateral) * price) / 1e36) * lltv) / l.debt;
        } catch {}
    }
}
