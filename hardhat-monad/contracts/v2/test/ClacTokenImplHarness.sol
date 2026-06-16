// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ClacTokenImpl} from "../ClacTokenImpl.sol";

/// @title ClacTokenImplHarness
/// @notice TEST-ONLY subclass of ClacTokenImpl. NEVER deployed to production — it is
///         not referenced by any ignition module. It exists solely so tests can drive
///         the holder set up to HOLDER_SOFT_CAP cheaply (without ~1500 real bonding-curve
///         buys, which are far too slow in the EVM interpreter) to exercise the
///         anti-griefing near-cap rule in buy().
contract ClacTokenImplHarness is ClacTokenImpl {
    /// @dev Append `count` distinct dummy holders directly to the holder set, keeping
    ///      the same invariants buy() maintains (isHolder, _holderIndex, _holders,
    ///      totalHolders). Call in batches to stay under the block gas limit.
    function testSeedHolders(uint256 count) external {
        for (uint256 i = 0; i < count; i++) {
            address h = address(uint160(uint256(keccak256(abi.encode(_holders.length, i)))));
            // Skip the astronomically unlikely collision with an existing holder.
            if (isHolder[h]) continue;
            isHolder[h] = true;
            _holderIndex[h] = _holders.length;
            _holders.push(h);
            totalHolders++;
        }
    }
}
