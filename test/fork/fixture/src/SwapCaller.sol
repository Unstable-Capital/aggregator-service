// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
}

/// @notice Calls an aggregator router the way the strategy's LeverageExecutor does: approve the router for exactly
/// the input, call it with the service's calldata, then clear the allowance. Fork tests only.
contract SwapCaller {
    event Swapped(uint256 amountOut, uint256 leftoverAllowance);

    error TokenCallFailed(address token);

    /// @return amountOut tokenOut received; leftoverAllowance what the router left of its allowance (should be 0).
    function swap(address tokenIn, address tokenOut, uint256 amountIn, address router, bytes calldata data)
        external
        returns (uint256 amountOut, uint256 leftoverAllowance)
    {
        uint256 before = IERC20(tokenOut).balanceOf(address(this));
        _approve(tokenIn, router, amountIn);
        (bool ok, bytes memory ret) = router.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        leftoverAllowance = IERC20(tokenIn).allowance(address(this), router);
        _approve(tokenIn, router, 0);
        amountOut = IERC20(tokenOut).balanceOf(address(this)) - before;
        emit Swapped(amountOut, leftoverAllowance);
    }

    /// @dev Reset to zero first: USDT reverts when changing one non-zero allowance to another.
    function _approve(address token, address spender, uint256 amount) private {
        _call(token, abi.encodeWithSelector(0x095ea7b3, spender, 0));
        if (amount > 0) _call(token, abi.encodeWithSelector(0x095ea7b3, spender, amount));
    }

    /// @dev ERC20 call that tolerates tokens returning nothing (USDT).
    function _call(address token, bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TokenCallFailed(token);
    }
}
