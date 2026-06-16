// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IRandomnessProvider} from "../interfaces/IRandomnessProvider.sol";

/// @title BrokenRandomnessProvider
/// @notice TEST ONLY. Simulates a misconfigured/dead randomness provider (e.g. a
///         stale Pyth Entropy address) to verify requestDeath() degrades to a
///         lottery-less finalize instead of permanently locking the pool.
/// @dev `feeReverts=true` reverts in getFee(); otherwise getFee returns 0 and
///      requestRandomness() reverts — exercising both try/catch fallbacks.
contract BrokenRandomnessProvider is IRandomnessProvider {
    bool public immutable feeReverts;

    constructor(bool _feeReverts) {
        feeReverts = _feeReverts;
    }

    function getFee() external view override returns (uint256) {
        require(!feeReverts, "fee broken");
        return 0;
    }

    function requestRandomness(address, bytes32)
        external
        payable
        override
        returns (uint64)
    {
        revert("request broken");
    }
}
