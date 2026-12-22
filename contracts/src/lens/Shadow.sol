// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice Tries many plans against live state in one `eth_call`, each from a clean start. Never deployed.
/// @dev    It creates a throwaway KuroiArb inside the call and acts as its executor, so the bot can measure real
///         opportunities before a contract exists, and compare candidate plans before choosing one.
contract Shadow {
    struct Outcome {
        bool ok;
        uint256 profit;
        uint256 gas;
        /// @dev First four bytes of the revert reason.
        bytes4 reason;
    }

    error Result(Outcome);

    /// @param init KuroiArb's creation code with constructor arguments naming this address as executor, or empty.
    /// @param arb  Used when `init` is empty: a deployed KuroiArb whose executor slot the caller has overridden.
    function run(bytes calldata init, address arb, bytes[] calldata plans)
        external
        returns (uint256 blockNumber, address used, Outcome[] memory out)
    {
        blockNumber = block.number;
        if (init.length > 0) {
            bytes memory code = init;
            assembly {
                arb := create(0, add(code, 32), mload(code))
            }
        }
        require(arb.code.length > 0, "shadow: no contract");
        used = arb;
        out = new Outcome[](plans.length);
        for (uint256 i; i < plans.length; ++i) {
            // `attempt` always reverts, which undoes the trade and carries the result out.
            try this.attempt(arb, plans[i]) {}
            catch (bytes memory e) {
                if (e.length == 4 + 4 * 32) {
                    assembly {
                        mstore(add(e, 4), sub(mload(e), 4))
                        e := add(e, 4)
                    }
                    out[i] = abi.decode(e, (Outcome));
                }
            }
        }
    }

    function attempt(address arb, bytes calldata plan) external {
        uint256 g = gasleft();
        (bool ok, bytes memory ret) = arb.call(plan);
        g -= gasleft();
        revert Result(Outcome(ok, ok ? abi.decode(ret, (uint256)) : 0, g, ok ? bytes4(0) : bytes4(ret)));
    }
}
